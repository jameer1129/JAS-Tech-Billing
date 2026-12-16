/* Shared invoice engine. Used by index.html and invoice.html. */
(function(){
  'use strict';

  const A4_WIDTH=794,A4_HEIGHT=1123;
  let CONFIG=null,html2pdfLoadPromise=null;

  /* ---- Images are embedded as data URLs while the PDF is built ----
     The PDF builder (html2canvas) re-requests every <img> from the server.
     With data URLs there is nothing to request, so it works from the
     service-worker cache and never depends on the network. */
  const assetDataUrls={};
  function assetSrc(path){return assetDataUrls[path]||path;}
  function blobToDataUrl(blob){
    return new Promise((resolve,reject)=>{
      const reader=new FileReader();
      reader.onload=()=>resolve(reader.result);
      reader.onerror=()=>reject(reader.error);
      reader.readAsDataURL(blob);
    });
  }
  /* One download attempt. The time limit is generous so slow 3G / weak
     mobile data can finish; it only exists to stop a connection that hangs. */
  async function fetchAssetOnce(path,timeoutMs){
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),timeoutMs);
    try{
      const res=await fetch(new URL(path,location.href).href,{signal:controller.signal});
      if(!res.ok)return false;
      const blob=await res.blob();
      if(!blob.size||!/^image\//i.test(blob.type))return false;
      assetDataUrls[path]=await blobToDataUrl(blob);
      return true;
    }catch(e){
      return false;
    }finally{
      clearTimeout(timer);
    }
  }
  /* Loads one image as a data URL: up to 3 attempts, and a request that is
     already in progress (e.g. from warmup) is shared, never downloaded twice. */
  const assetPromises={};
  function loadAssetAsDataUrl(path){
    if(assetDataUrls[path])return Promise.resolve(true);
    if(assetPromises[path])return assetPromises[path];
    const p=(async()=>{
      for(let attempt=0;attempt<3;attempt++){
        if(await fetchAssetOnce(path,60000))return true;
        await new Promise(r=>setTimeout(r,700*(attempt+1)));
      }
      return false;
    })();
    assetPromises[path]=p;
    p.then(ok=>{if(!ok)delete assetPromises[path];});
    return p;
  }
  function neededAssetPaths(data){
    const d=normalizeData(data),c=CONFIG||{},a=c.assets||{},list=[];
    if(a.horizontalLogo)list.push(a.horizontalLogo);
    if(d.showWatermark&&c.display?.showWatermark!==false&&a.watermark)list.push(a.watermark);
    const qr=qrAssetPath(c,d);
    if(c.display?.showQr!==false&&d.showQr&&qr)list.push(qr);
    if(c.display?.showSignature!==false&&d.showSignature&&a.signature)list.push(a.signature);
    return [...new Set(list)];
  }
  /* Loads every image the invoice needs. Returns the list of paths that
     could NOT be loaded (empty array = all good). */
  async function preloadAssets(data){
    const paths=neededAssetPaths(data).filter(path=>!assetDataUrls[path]);
    if(!paths.length)return [];
    const results=await Promise.all(paths.map(loadAssetAsDataUrl));
    return paths.filter((_,i)=>!results[i]);
  }

  function configure(config){
    CONFIG=config||{};
    return CONFIG;
  }
  /* One date style everywhere: DD-MM-YYYY (accepts YYYY-MM-DD, DD/MM/YYYY, DD-MM-YYYY). */
  function formatInvoiceDate(v){
    const s=String(v==null?'':v).trim();
    if(!s)return '';
    let m=s.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if(m)return m[3]+'-'+m[2]+'-'+m[1];
    m=s.match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})$/);
    if(m)return m[1].padStart(2,'0')+'-'+m[2].padStart(2,'0')+'-'+m[3];
    return s;
  }
  function roundMoney(n){return Math.round((Number(n)||0)*100)/100;}
  function escapeHtml(str){
    if(str==null||str==='')return '';
    return String(str).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#039;');
  }
  function formatCurrency(amount,includeSymbol=true){
    const symbol=includeSymbol?((CONFIG&&CONFIG.invoice&&CONFIG.invoice.currencySymbol)||'₹'):'';
    return symbol+' '+(Number(amount)||0).toLocaleString('en-IN',{maximumFractionDigits:2,minimumFractionDigits:2});
  }
  /* Address opened (in a new tab) when the QR is tapped. config.scanner.linkUrl, or
     the QR image itself when it is empty. linkEnabled:false turns the link off. */
  function getQrLinkUrl(c,ctx){
    const sc=(c&&c.scanner)||{};
    if(sc.linkEnabled===false)return '';
    const raw=String(sc.linkUrl||'').trim()||String((c&&c.assets&&c.assets.scannerQr)||'').trim();
    if(!raw)return '';
    try{
      const u=new URL(raw,location.href);
      if(!/^https?:$/.test(u.protocol))return '';
      /* A custom page (e.g. payment.html) gets the bill amount and invoice number;
         the plain QR-image fallback is left untouched. */
      if(String(sc.linkUrl||'').trim()&&ctx){
        const amt=Number(ctx.amount);
        if(sc.linkAmountParam&&Number.isFinite(amt)&&amt>0)u.searchParams.set(sc.linkAmountParam,String(roundMoney(amt)));
        if(sc.linkInvoiceParam&&ctx.invoiceNumber)u.searchParams.set(sc.linkInvoiceParam,String(ctx.invoiceNumber));
      }
      return u.href;
    }catch(e){return '';}
  }
  /* Where the QR sits on its page, so the PDF can get a clickable area exactly over it. */
  function measureQrLink(root,url){
    if(!url)return null;
    const qr=root.querySelector('.qr-block'),page=qr&&qr.closest('.invoice-page');
    if(!page)return null;
    const pages=Array.from(root.querySelectorAll('.invoice-page')),r=qr.getBoundingClientRect(),pr=page.getBoundingClientRect();
    if(!r.width||!r.height)return null;
    return {url,pageIndex:pages.indexOf(page),x:r.left-pr.left,y:r.top-pr.top,w:r.width,h:r.height};
  }
  function formatServiceLabel(text){
    const words=String(text||'').split(' ');
    return words.length>1?escapeHtml(words[0])+'<br>'+escapeHtml(words.slice(1).join(' ')):escapeHtml(text);
  }
  function normalizeData(data){
    const d=data||{};
    return {
      invoiceNumber:d.invoiceNumber||'AUTO',
      dateStr:formatInvoiceDate(d.dateStr),
      customer:{name:d.customer?.name||'',address:d.customer?.address||'',mobile:d.customer?.mobile||''},
      products:Array.isArray(d.products)?d.products:[],
      serviceCharge:toServiceCharge(d.serviceCharge),
      notes:d.notes==null?null:String(d.notes),
      includeNotesOnPdf:d.includeNotesOnPdf!==false,
      showWatermark:d.showWatermark!==false,
      showQr:d.showQr!==false,
      showSignature:d.showSignature!==false,
      docType:d.docType==='quotation'?'quotation':'invoice'
    };
  }
  /* ---- Document type: 'invoice' (default) or 'quotation' ----
     Only wording, QR and file name differ; layout, maths and pagination are shared. */
  const DOC_LABELS={
    invoice:{title:'INVOICE',no:'Invoice No.',to:'BILL TO',icon:'fa-hand-pointer',prefix:'Invoice_'},
    quotation:{title:'QUOTATION',no:'Quotation No.',to:'QUOTE TO',icon:'fa-message',prefix:'Quotation_'}
  };
  /* Invoice -> payment QR. Quotation -> WhatsApp QR that opens a chat. */
  function qrAssetPath(c,d){const a=(c&&c.assets)||{};return d.docType==='quotation'?a.whatsappQr:a.scannerQr;}
  function qrCaption(c,d){return d.docType==='quotation'?((c.quotation&&c.quotation.qrCaption)||'Scan to Chat'):((c.scanner&&c.scanner.scannerCaption)||'');}
  function resolveQrLink(c,d,amount){
    if(d.docType!=='quotation')return getQrLinkUrl(c,{amount,invoiceNumber:d.invoiceNumber});
    const q=c.quotation||{},num=String(c.company?.whatsapp||'').replace(/\D/g,'');
    if(q.linkEnabled===false||!num)return '';
    return 'https://wa.me/'+num+'?text='+encodeURIComponent(String(q.whatsappText||'Hi, I would like to discuss Quotation {no}.').replace('{no}',d.invoiceNumber));
  }
  /* ---- Quantity: free text ("5", "23 liters", "2.5 m", "") ----
     The FIRST number in the text is used for maths; the words are display only.
     "1,000 kg" -> 1000. Empty / words only / 0 -> 0 (no usable quantity).
     Keep this rule identical to public.parse_qty() in schema.sql. */
  function parseQtyNumber(raw){
    if(raw==null)return 0;
    const m=String(raw).replace(/,/g,'').match(/\d+(?:\.\d+)?/);
    return m?(Number(m[0])||0):0;
  }
  /* A line with no usable quantity (empty, 0, or only words) is billed as ONE unit,
     so its rate still counts. Set to false if such lines should bill as 0 instead. */
  const BILL_MISSING_QTY_AS_ONE=true;
  function lineAmount(p){
    const q=parseQtyNumber(p.qty);
    const units=q>0?q:(BILL_MISSING_QTY_AS_ONE?1:0);
    return roundMoney(units*(Number(p.rate)||0));
  }
  /* What the QTY column shows: the text as typed, or "-" when there is no number. */
  function formatQtyDisplay(raw){
    const text=String(raw==null?'':raw).trim();
    return parseQtyNumber(text)>0?text:'-';
  }
  /* Service charge: a number >= 0 means "on"; anything else (null, '', text, negative) means "off". */
  function toServiceCharge(v){
    if(v==null||v==='')return null;
    const n=Number(v);
    return (Number.isFinite(n)&&n>=0)?roundMoney(n):null;
  }
  function calculateTotals(products,serviceCharge){
    let totalItems=products.length,totalQty=0,itemsTotal=0;
    for(const p of products){
      totalQty+=parseQtyNumber(p.qty);
      itemsTotal+=lineAmount(p);
    }
    itemsTotal=roundMoney(itemsTotal);
    const sc=toServiceCharge(serviceCharge);
    return {totalItems,totalQty:roundMoney(totalQty),itemsTotal,serviceCharge:sc,grandTotal:roundMoney(itemsTotal+(sc||0))};
  }
  function buildProductMetaHtml(p){
    const bits=[];
    if(p.description)bits.push(`<div class="prod-desc-line">${escapeHtml(p.description)}</div>`);
    if(p.serial)bits.push(`<div class="prod-sn-line"><span class="sn-label">S/N:</span> <span class="sn-value">${escapeHtml(p.serial)}</span></div>`);
    return bits.length?`<div class="prod-meta">${bits.join('')}</div>`:'';
  }
  function buildInvRowHtml(p,idx){
    return `<tr><td class="idx">${idx}.</td><td><div class="prod-name">${escapeHtml(p.name)}</div>${buildProductMetaHtml(p)}</td><td class="num" style="text-align:center;font-weight:500;">${escapeHtml(formatQtyDisplay(p.qty))}</td><td class="num">${formatCurrency(p.rate,false)}</td><td class="num">${formatCurrency(lineAmount(p),false)}</td></tr>`;
  }
  function measureBlocks(blocksObj){
    const temp=document.createElement('div');
    temp.style.cssText='position:absolute;left:-9999px;top:0;width:704px;visibility:hidden;';
    document.body.appendChild(temp);
    const wrappers={};
    for(const key in blocksObj){
      const w=document.createElement('div');
      w.innerHTML=blocksObj[key];
      temp.appendChild(w);
      wrappers[key]=w;
    }
    const heights={};
    for(const key in wrappers)heights[key]=wrappers[key].getBoundingClientRect().height;
    temp.remove();
    return heights;
  }
  function measureTableParts(products){
    const temp=document.createElement('div');
    temp.style.cssText='position:absolute;left:-9999px;top:0;width:704px;visibility:hidden;';
    document.body.appendChild(temp);
    temp.innerHTML=`<table class="inv-table"><thead><tr><th class="idx">#</th><th>PRODUCT / DESCRIPTION</th><th class="col-qty">QTY</th><th class="col-rate num">RATE (₹)</th><th class="col-amt num">AMOUNT (₹)</th></tr></thead><tbody>${products.map((p,i)=>buildInvRowHtml(p,i+1)).join('')}</tbody></table>`;
    const theadHeight=temp.querySelector('thead').getBoundingClientRect().height;
    const rowHeights=Array.from(temp.querySelectorAll('tbody tr')).map(r=>r.getBoundingClientRect().height);
    temp.remove();
    return {theadHeight,rowHeights};
  }

  function renderInvoiceTemplate(data,targetContainerId='invoiceRoot'){
    const root=document.getElementById(targetContainerId);
    if(!root)throw new Error('Invoice render target not found.');
    const d=normalizeData(data),c=CONFIG||{},L=DOC_LABELS[d.docType];
    const {totalItems,totalQty,serviceCharge,grandTotal}=calculateTotals(d.products,d.serviceCharge);

    const page1HeaderHtml=`<div class="inv-header"><img src="${escapeHtml(assetSrc(c.assets?.horizontalLogo||''))}" class="inv-header__logo" crossOrigin="anonymous" alt="${escapeHtml(c.company?.name||'')}"><div class="inv-header__right"><div class="inv-header__ribbon"><span class="inv-header__ribbon-text">${L.title}</span><span class="inv-header__ribbon-stripe"></span><span class="inv-header__ribbon-stripe"></span></div><div class="inv-header__meta"><div class="row"><span class="k">${L.no}</span><span class="sep">:</span><span class="v">${escapeHtml(d.invoiceNumber)}</span></div><div class="row"><span class="k">Date</span><span class="sep">:</span><span class="v">${escapeHtml(d.dateStr)}</span></div></div></div></div><hr class="inv-divider"><div class="inv-customer"><div class="inv-customer__icon"><i class="fa-solid fa-user"></i></div><div class="inv-customer__details"><div class="inv-customer__label">${L.to}</div><div class="inv-customer__name">${escapeHtml(d.customer.name)}</div>${d.customer.address?`<div class="inv-customer__address">${escapeHtml(d.customer.address)}</div>`:''}${d.customer.mobile?`<div class="inv-customer__line">Mobile: ${escapeHtml(d.customer.mobile)}</div>`:''}</div></div>`;

    const qrVisible=c.display?.showQr!==false&&d.showQr;
    const signatureVisible=c.display?.showSignature!==false&&d.showSignature;
    const qrLinkUrl=resolveQrLink(c,d,grandTotal);

    const footerHtml=`<div class="inv-footer"><div class="inv-footer-details"><div class="contact-block"><div><i class="fa-solid fa-location-dot"></i> <span>${(c.company?.addressLines||[]).map(escapeHtml).join('<br>')}</span></div><div><i class="fa-solid fa-phone"></i> <span>${escapeHtml(c.company?.phone||'')}</span></div><div><i class="fa-solid fa-envelope"></i> <span>${escapeHtml(c.company?.email||'')}</span></div></div>${qrVisible?`${qrLinkUrl?`<a class="qr-block" href="${escapeHtml(qrLinkUrl)}" target="_blank" rel="noopener noreferrer">`:'<div class="qr-block">'}<img src="${escapeHtml(assetSrc(qrAssetPath(c,d)||''))}" crossOrigin="anonymous" alt="QR Code"><span ><i class="fa-solid ${L.icon}"></i> ${escapeHtml(qrCaption(c,d))}</span>${qrLinkUrl?'</a>':'</div>'}`:''}${signatureVisible?`<div class="sign-block"><div class="for-line">${escapeHtml(c.signatureBlock?.forLine||'')}</div><img src="${escapeHtml(assetSrc(c.assets?.signature||''))}" crossOrigin="anonymous" alt="Signature"><div class="auth-line">${escapeHtml(c.signatureBlock?.authLine||'')}</div></div>`:''}</div><div class="inv-services">${(c.services||[]).map((s,i)=>`${i>0?'<span class="inv-services__sep"></span>':''}<div class="inv-services__item"><i class="fa-solid ${escapeHtml(s.icon)}"></i> <div>${formatServiceLabel(s.label)}</div></div>`).join('')}</div><div class="inv-thanks-container"><div class="inv-thanks-line left"></div><div class="inv-thanks">${escapeHtml(c.footer?.thankYouMessage||'')}</div><div class="inv-thanks-line right"></div></div><div class="inv-copy">${escapeHtml(c.footer?.copyrightLine||'')}</div></div>`;

    const notesText=d.notes===null?(c.invoice?.defaultNotes||''):String(d.notes||'').trim();
    const showNotes=c.display?.showNotes!==false&&notesText&&d.includeNotesOnPdf;
    const notesHtml=showNotes?`<div class="inv-notes"><div class="inv-notes__label"><i class="fa-solid fa-clipboard-list" style="font-size:16px"></i> NOTES</div><div class="inv-notes__text">${escapeHtml(notesText)}</div></div>`:'';

    const summaryHtml=`<div class="inv-summary">${c.display?.showTotalItems?`<div class="inv-summary__row"><span>TOTAL ITEMS</span><b>${totalItems}</b></div>`:''}${c.display?.showTotalQuantity?`<div class="inv-summary__row"><span>TOTAL QUANTITY</span><b>${totalQty}</b></div>`:''}${serviceCharge!==null?`<div class="inv-summary__row service-charge"><span>SERVICE CHARGE</span><b>${formatCurrency(serviceCharge,true)}</b></div>`:''}<div class="inv-summary__total"><span class="label" style="font-size:16px;">GRAND TOTAL</span><span class="value">${formatCurrency(grandTotal,true)}</span></div></div>`;

    const watermarkHtml=d.showWatermark&&c.display?.showWatermark!==false?`<img src="${escapeHtml(assetSrc(c.assets?.watermark||''))}" class="inv-watermark" crossOrigin="anonymous" alt="Watermark Background">`:'';

    const PAGE_HEIGHT=A4_HEIGHT,PAGE_PAD_TOP=40,PAGE_PAD_BOTTOM=30,TABLE_MARGIN_TOP=12,TABLE_BORDER=2,SAFETY_MARGIN=10;
    const products=d.products,chunks=[];

    if(!products.length){
      chunks.push({isLast:true,products:[],rowsHeight:0});
    }else{
      const contPageHeaderSample=`<div class="page-continuation-header"><div class="cont-left"><img src="${escapeHtml(assetSrc(c.assets?.horizontalLogo||''))}" class="cont-logo" alt=""><div class="inv-header__ribbon" style="margin-bottom:0;padding:3px 45px 3px 25px;font-size:14px;"><span class="inv-header__ribbon-text">${L.title}</span></div><span class="cont-page-count">(Page 1 of 1)</span></div><div class="cont-inv-no">No. ${escapeHtml(d.invoiceNumber)}</div></div>`;
      const bottomRowHtml=`<div class="inv-bottom-row">${showNotes?notesHtml:''}${summaryHtml}</div>`;
      const blockHeights=measureBlocks({page1Header:page1HeaderHtml,contHeader:contPageHeaderSample,bottomRow:bottomRowHtml,footer:footerHtml});
      const page1HeaderHeight=blockHeights.page1Header;
      const contHeaderHeight=blockHeights.contHeader;
      const bottomExtra=blockHeights.bottomRow+blockHeights.footer+TABLE_MARGIN_TOP;
      const {theadHeight,rowHeights}=measureTableParts(products);

      const page1Budget=PAGE_HEIGHT-PAGE_PAD_TOP-PAGE_PAD_BOTTOM-page1HeaderHeight-TABLE_MARGIN_TOP-theadHeight-TABLE_BORDER-SAFETY_MARGIN;
      const contBudget=PAGE_HEIGHT-PAGE_PAD_TOP-PAGE_PAD_BOTTOM-contHeaderHeight-TABLE_MARGIN_TOP-theadHeight-TABLE_BORDER-SAFETY_MARGIN;

      let i=0;
      while(i<products.length){
        const isFirstPage=chunks.length===0,budget=isFirstPage?page1Budget:contBudget;
        let sum=0,j=i;
        while(j<products.length){
          if(sum+rowHeights[j]>budget&&j>i)break;
          sum+=rowHeights[j];
          j++;
        }
        chunks.push({isLast:false,products:products.slice(i,j),rowsHeight:sum});
        i=j;
      }

      if(!chunks.length)chunks.push({isLast:false,products:[],rowsHeight:0});

      const last=chunks[chunks.length-1],budgetForLast=chunks.length===1?page1Budget:contBudget;
      if(last.rowsHeight+bottomExtra<=budgetForLast)last.isLast=true;
      else chunks.push({isLast:true,products:[],rowsHeight:0});
    }

    const totalPages=chunks.length;
    let pagesHtml='',globalIdx=1;

    chunks.forEach((chunk,pageIndex)=>{
      const isFirstPage=pageIndex===0,isLastPage=chunk.isLast,pageNum=pageIndex+1;
      const rowsHtml=chunk.products.map(p=>buildInvRowHtml(p,globalIdx++)).join('');
      const contPageHeaderHtml=`<div class="page-continuation-header"><div class="cont-left"><img src="${escapeHtml(assetSrc(c.assets?.horizontalLogo||''))}" class="cont-logo" crossOrigin="anonymous" alt="${escapeHtml(c.company?.name||'')}"><span class="cont-page-count">(Page ${pageNum} of ${totalPages})</span></div><div class="cont-inv-no"><div class="inv-header__ribbon" style="margin-bottom:0;padding:3px 45px 3px 25px;font-size:14px;"><span class="inv-header__ribbon-text">${L.title}</span><span class="inv-header__ribbon-stripe"></span><span class="inv-header__ribbon-stripe"></span></div>No. ${escapeHtml(d.invoiceNumber)}</div></div>`;
      const tableHtml=chunk.products.length?`<table class="inv-table"><thead><tr><th class="idx">#</th><th>PRODUCT / DESCRIPTION</th><th class="col-qty">QTY</th><th class="col-rate num">RATE (₹)</th><th class="col-amt num">AMOUNT (₹)</th></tr></thead><tbody>${rowsHtml}</tbody></table>`:'';

      pagesHtml+=`<div class="invoice-page ${isFirstPage?'':'page-continuation'}">${isFirstPage?page1HeaderHtml:contPageHeaderHtml}<div class="inv-table-wrap">${tableHtml}</div>${isLastPage?`<div class="inv-bottom-row">${showNotes?notesHtml:''}${summaryHtml}</div>${footerHtml}`:''}${watermarkHtml}</div>`;
    });

    root.innerHTML=pagesHtml;
    return root;
  }

  function fitInvoiceToSinglePage(targetContainerId='invoiceRoot'){
    const root=document.getElementById(targetContainerId);
    if(!root)return;
    root.querySelectorAll('.invoice-page').forEach(page=>{
      page.classList.remove('compact','compact-2');
      if(page.scrollHeight>A4_HEIGHT)page.classList.add('compact');
      if(page.scrollHeight>A4_HEIGHT)page.classList.add('compact-2');
    });
  }

  function waitForImages(root){
    const imgs=Array.from(root.querySelectorAll('img'));
    return Promise.all(imgs.map(async img=>{
      try{
        if(!img.complete)await new Promise((res,rej)=>{img.onload=res;img.onerror=rej;});
        if(typeof img.decode==='function')await img.decode();
      }catch(e){console.warn('Asset load bypassed:',img.src);}
    }));
  }

  function loadHtml2Pdf(){
    if(window.html2pdf)return Promise.resolve(window.html2pdf);
    if(html2pdfLoadPromise)return html2pdfLoadPromise;
    html2pdfLoadPromise=new Promise((resolve,reject)=>{
      const script=document.createElement('script');
      script.src='https://cdnjs.cloudflare.com/ajax/libs/html2pdf.js/0.10.1/html2pdf.bundle.min.js';
      script.onload=()=>resolve(window.html2pdf);
      script.onerror=e=>{html2pdfLoadPromise=null;reject(e);};
      document.head.appendChild(script);
    });
    return html2pdfLoadPromise;
  }

  /* ---- Shared PDF helpers (used by index.html AND invoice.html) ---- */

  /* Creates the off-screen render area if the page does not have it. */
  function ensureRenderTarget(rootId,wrapperId){
    let root=document.getElementById(rootId),wrapper=document.getElementById(wrapperId);
    if(root&&wrapper)return;
    let host=document.getElementById('pdfRenderWrap');
    if(!host){host=document.createElement('div');host.id='pdfRenderWrap';document.body.appendChild(host);}
    if(!wrapper){wrapper=document.createElement('div');wrapper.id=wrapperId;wrapper.className='pdf-wrapper-container';host.appendChild(wrapper);}
    if(!root){root=document.createElement('div');root.id=rootId;root.className='invoice-render';wrapper.appendChild(root);}
  }

  /* The engine owns its stylesheet; share loading and retry after failure. */
  const stylesheetUrl=new URL('./invoice-engine.css',document.currentScript?.src||location.href).href;
  let stylesheetLoadPromise=null;
  function loadStylesheet(){
    if(stylesheetLoadPromise)return stylesheetLoadPromise;
    const existing=Array.from(document.querySelectorAll('link[rel="stylesheet"]')).find(link=>link.href===stylesheetUrl);
    if(existing?.sheet)return Promise.resolve(existing);
    const link=existing||document.createElement('link');
    link.rel='stylesheet';
    link.href=stylesheetUrl;
    stylesheetLoadPromise=new Promise((resolve,reject)=>{
      link.addEventListener('load',()=>resolve(link),{once:true});
      link.addEventListener('error',()=>{
        link.remove();
        stylesheetLoadPromise=null;
        reject(new Error('Invoice stylesheet could not be loaded.'));
      },{once:true});
      if(!existing)document.head.appendChild(link);
    });
    return stylesheetLoadPromise;
  }
  loadStylesheet().catch(()=>{});

  /* One check for everything an invoice needs: the stylesheet + every image.
     Returns the list of missing things (empty array = all good). */
  async function checkAssets(data){
    const missing=[];
    const [cssReady,images]=await Promise.all([
      loadStylesheet().then(()=>true,()=>false),
      preloadAssets(data).catch(e=>{
        console.warn('Invoice asset check failed:',e);
        return ['(asset check error)'];
      })
    ]);
    if(!cssReady)missing.push('invoice-engine.css');
    missing.push(...images);
    return missing;
  }

  /* Shared readiness check for preview and PDF rendering. */
  const ASSETS_ERROR_MESSAGE='Invoice images could not be loaded, so the PDF was not created. Please check your internet and try again.';
  async function ensureAssetsAvailable(data,onFail){
    const missing=await checkAssets(data);
    if(missing.length){
      console.warn('Invoice assets unavailable, PDF not generated:',missing);
      if(typeof onFail==='function'){try{onFail(ASSETS_ERROR_MESSAGE,missing);}catch(e){}}
    }
    return missing.length===0;
  }

  async function renderPreparedInvoice(data,targetContainerId){
    if(!(await ensureAssetsAvailable(data)))throw new Error(ASSETS_ERROR_MESSAGE);
    renderInvoiceTemplate(data,targetContainerId);
  }

  /* Starts the html2pdf download during idle time so the first PDF is fast.
     Skipped on data-saver / very slow connections. */
  function warmup(data){
    const conn=navigator.connection||navigator.mozConnection||navigator.webkitConnection;
    if(conn){
      if(conn.saveData)return;
      if(conn.effectiveType&&['slow-2g','2g'].includes(conn.effectiveType)&&!data)return;
    }
    /* Download the logo / QR / signature in the background now, so on a slow
       connection they are already ready when the PDF button is pressed. */
    if(data){try{preloadAssets(data).catch(()=>{});}catch(e){}}
    if(window.html2pdf||html2pdfLoadPromise)return;
    const schedule=typeof window.requestIdleCallback==='function'
      ?cb=>window.requestIdleCallback(cb,{timeout:4000})
      :cb=>setTimeout(cb,2000);
    schedule(()=>{loadHtml2Pdf().catch(()=>{});});
  }

  /* Saves a blob as a file (same behaviour for employee and customer). */
  function downloadBlob(blob,filename){
    const url=URL.createObjectURL(blob);
    const a=document.createElement('a');
    a.href=url;a.download=filename;a.style.display='none';
    document.body.appendChild(a);a.click();a.remove();
    setTimeout(()=>URL.revokeObjectURL(url),3000);
  }

  const stylesheetText=new Map();
  async function buildPdfBlob(data,targetContainerId,wrapperId){
    const root=document.getElementById(targetContainerId),wrapper=document.getElementById(wrapperId);
    if(!root||!wrapper)throw new Error('Invoice PDF render target not found.');

    await renderPreparedInvoice(data,targetContainerId);
    await waitForImages(root);
    await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
    fitInvoiceToSinglePage(targetContainerId);
    void wrapper.offsetHeight;

    // The invoice stylesheet is read once (from the service-worker cache) and
    // injected into html2canvas's page copy as a <style> tag, so the copy does
    // not request invoice-engine.css from the server again.
    const cssLink=await loadStylesheet();
    let inlineCss='';
    if(cssLink){
      const href=cssLink.href;
      inlineCss=stylesheetText.get(href)||'';
      if(!inlineCss){
        try{
          const cssRes=await fetch(href);
          if(cssRes.ok){
            inlineCss=await cssRes.text();
            if(inlineCss)stylesheetText.set(href,inlineCss);
          }
        }catch(e){inlineCss='';}
      }
    }

    const qrData=normalizeData(data);
    const qrLink=measureQrLink(root,resolveQrLink(CONFIG||{},qrData,calculateTotals(qrData.products,qrData.serviceCharge).grandTotal));
    const invoiceNumber=qrData.invoiceNumber;
    const filePrefix=qrData.docType==='quotation'?(CONFIG.quotation?.filePrefix||DOC_LABELS.quotation.prefix):(CONFIG.invoice?.filePrefix||DOC_LABELS.invoice.prefix);
    const opt={
      margin:0,
      filename:`${filePrefix}${invoiceNumber}.pdf`,
      image:{type:'jpeg',quality:0.95},
      html2canvas:{
        scale:3,
        useCORS:true,
        allowTaint:true,
        backgroundColor:'#FFFFFF',
        logging:false,
        width:A4_WIDTH,
        windowWidth:A4_WIDTH,
        scrollX:0,
        scrollY:0,
        x:0,
        y:0,
        // html2canvas clones the whole page; skip the app's own <img> tags
        // (logos in the loader / app bar) so it does not request them again.
        ignoreElements:(el)=>{
          if(inlineCss&&el.tagName==='LINK'&&cssLink&&el.href===cssLink.href)return true;
          return (el.localName==='img'||el.localName==='image')&&!el.closest('#'+wrapperId+', .html2pdf__container');
        },
        onclone:(clonedDoc)=>{
          if(!inlineCss)return;
          const style=clonedDoc.createElement('style');
          style.textContent=inlineCss;
          clonedDoc.head.appendChild(style);
        }
      },
      jsPDF:{unit:'px',format:[A4_WIDTH,A4_HEIGHT],orientation:'portrait'},
      pagebreak:{mode:['css','legacy']}
    };

    const html2pdfFn=await loadHtml2Pdf();
    /* Add the clickable QR area on the page that holds the QR (the last page). */
    const blob=await html2pdfFn().set(opt).from(wrapper).toPdf().get('pdf').then(pdf=>{
      if(!qrLink)return;
      try{
        const pg=Math.min(Math.max(qrLink.pageIndex+1,1),pdf.internal.getNumberOfPages());
        pdf.setPage(pg);
        pdf.link(qrLink.x,qrLink.y,qrLink.w,qrLink.h,{url:qrLink.url});
      }catch(e){console.warn('QR link not added:',e);}
    }).outputPdf('blob');
    return {blob,filename:opt.filename};
  }

  /* The ONE function both pages call to make the invoice PDF. */
  async function generatePdfBlob(data,targetContainerId='invoiceRoot',wrapperId='pdfWrapper'){
    ensureRenderTarget(targetContainerId,wrapperId);
    try{
      return await buildPdfBlob(data,targetContainerId,wrapperId);
    }finally{
      const r=document.getElementById(targetContainerId);
      if(r)r.innerHTML='';
    }
  }

  window.InvoiceEngine={
    configure,
    preloadAssets,
    checkAssets,
    ensureAssetsAvailable,
    loadHtml2Pdf,
    warmup,
    downloadBlob,
    renderInvoiceTemplate,
    renderPreparedInvoice,
    generatePdfBlob,
    fitInvoiceToSinglePage,
    formatCurrency,
    calculateTotals,
    parseQtyNumber,
    lineAmount,
    formatQtyDisplay,
    toServiceCharge,
    escapeHtml,
    normalizeData,
    formatInvoiceDate,
    A4_WIDTH,
    A4_HEIGHT
  };
})();