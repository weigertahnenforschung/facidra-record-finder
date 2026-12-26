const {loadCatalog,resolveGov,rankedParishes,candidateBooks,coordinates,urlSafe}=require('./catalog');
const {Vision,BudgetError,ApiError,CONTEXT_MODEL,DETAIL_MODEL}=require('./vision');
const clamp=(v,d,min,max)=>Math.max(min,Math.min(max,Number.isFinite(+v)&&String(v).trim()!==''?Math.floor(+v):d));
function query(body){
  const n=(v,max)=>String(v||'').trim().slice(0,max);
  const type=body.type,place=n(body.place,200),name=n(body.name,180),partner=n(body.partner,180),extra=n(body.extra,1000),startYear=+body.startYear,endYear=+body.endYear;
  if(!['birth','marriage','death'].includes(type)||!place||!name||!Number.isInteger(startYear)||!Number.isInteger(endYear)||startYear<1000||endYear<startYear||endYear>new Date().getFullYear())throw Error('Bitte Eintragsart, Name, Ort und einen gültigen Zeitraum eingeben.');
  const q={type,place,name,partner,extra,startYear,endYear,radiusKm:clamp(body.radiusKm,30,1,200),maxParishes:clamp(body.maxParishes,8,1,50),maxCalls:clamp(body.maxCalls,180,1,1500),exhaustive:body.exhaustive===true,gov:body.gov!==false,stopOnMatch:body.stopOnMatch!==false};
  if(body.lat!==''&&body.lon!==''&&body.lat!=null&&body.lon!=null){q.lat=Number(body.lat);q.lon=Number(body.lon);if(!coordinates(q))throw Error('Ungültige Koordinaten.');}
  return q;
}
function log(job,message){job.progress=message;job.logs.push({at:new Date().toISOString(),message});if(job.logs.length>150)job.logs.shift();}
function anchor(c,q){return c&&c.hasEntries&&c.confidence==='high'&&[q.type,'mixed'].includes(c.kind)&&Number.isInteger(c.firstYear)&&Number.isInteger(c.lastYear)&&c.firstYear>=1000&&c.lastYear>=c.firstYear&&c.lastYear<=2100;}
function selectPages(pages,anchors,book,q) {
  // Restrict only a single-type, monotone register with reliable anchors; mixed or
  // out-of-order books are treated conservatively. Both edge gaps remain searchable.
  if(q.exhaustive||book.types.length!==1||book.types[0]!==q.type||anchors.length<2)return pages;
  if(anchors.some((a,i)=>i>0&&a.c.firstYear<anchors[i-1].c.firstYear))return pages;
  const valid=anchors.filter(a=>anchor(a.c,q)&&a.c.kind===q.type);
  if(valid.length<2)return pages;
  const selected=new Set();
  for(let i=0;i<valid.length-1;i++){
    const a=valid[i],b=valid[i+1];
    // Anchors on each side must not be separated by an unusually wide unreadable gap.
    if(b.i-a.i>12||a.c.firstYear<=q.endYear+1&&b.c.lastYear>=q.startYear-1)
      for(let j=Math.max(0,a.i-1);j<=Math.min(pages.length-1,b.i+1);j++)selected.add(j);
  }
  const first=valid[0],last=valid[valid.length-1];
  if(first.c.lastYear>=q.startYear-1||first.i>12)for(let i=0;i<=first.i;i++)selected.add(i);
  if(last.c.firstYear<=q.endYear+1||pages.length-1-last.i>12)for(let i=last.i;i<pages.length;i++)selected.add(i);
  // No confident bracketing result: don't report a false negative.
  return selected.size?pages.filter((_,i)=>selected.has(i)):pages;
}
function bbox(v){if(!Array.isArray(v)||v.length!==4||!v.every(x=>typeof x==='number'&&Number.isFinite(x)))return null;const [l,t,r,b]=v;if(l<0||t<0||r>1000||b>1000||r<=l||b<=t)return null;return [l,t,r,b];}
async function run(job,key){
  const q=job.query,vision=new Vision(job,key,q.maxCalls);
  const offered=[];
  try{
    log(job,'Lade lokalen Pfarrei- und Bücherkatalog …');
    const parishes=await loadCatalog();
    job.catalogCount=parishes.length;
    let places=[];
    if(q.gov&&!coordinates(q)){
      log(job,'Prüfe historische Orts- und Pfarrzugehörigkeiten im GOV …');
      try{const found=await resolveGov(q.place,q.startYear,q.endYear,job.controller.signal);places=found.places;job.govTruncated=found.truncated;}catch(e){job.warnings.push('GOV nicht verfügbar: '+e.message);}
    }
    vision.check();
    job.locations=places;
    if(places.length>1&&!coordinates(q))job.warnings.push('Mehrdeutiger Ortsname: mehrere GOV-Orte berücksichtigt. Bei Bedarf Koordinaten zur Eingrenzung angeben.');
    if(job.govTruncated)job.warnings.push('GOV lieferte mehr Orte als verarbeitet werden konnten.');
    const ranked=rankedParishes(parishes,q,places);
    job.parishes=ranked.slice(0,q.maxParishes).map(e=>({name:e.p.name,url:e.p.url||null,distanceKm:e.km,reason:e.historical?'GOV-Zugehörigkeit':e.exact?'Ortsname / Filiale':'Umkreis'}));
    if(ranked.length>q.maxParishes)job.warnings.push('Pfarreilimit erreicht; nicht alle Pfarreien berücksichtigt.');
    const books=candidateBooks(ranked,q);
    job.books=books.map(b=>({title:b.title,parish:b.parish,signature:b.signature,type:b.types,start:b.start,end:b.end,sourceUrl:b.sourceUrl,pageCount:b.pages.length}));
    if(!books.length){job.status='needs-data';log(job,'Keine passenden lokal verfügbaren Bücher. Archivdaten importieren oder GOV-Treffer prüfen.');return;}
    log(job,books.length+' passende Bücher aus '+job.parishes.length+' Pfarreien.');
    for(const book of books){
      vision.check();
      const pages=book.pages.filter(p=>Number.isInteger(+p.page)&&+p.page>0&&(p.file||p.relativePath)).sort((a,b)=>a.page-b.page).filter((p,i,a)=>i===0||+p.page!==+a[i-1].page);
      if(!pages.length){job.warnings.push(book.title+': keine lokalen Scans.');job.stats.missingBooks++;continue;}
      job.stats.totalPages+=pages.length;
      const gaps=pages.some((p,i)=>i>0&&+p.page!==+pages[i-1].page+1)||+pages[0].page>1||(Number.isInteger(+book.pageCount)&&+book.pageCount>pages.length);
      if(gaps){job.stats.partialBooks++;job.warnings.push(book.title+': lokale Seitenfolge enthält Lücken oder beginnt nicht bei Seite 1.');}
      const anchors=[];const used=new Set();
      const indices=[...new Set([0,...pages.map((_,i)=>i).filter(i=>(i+1)%10===0),pages.length-1])];
      if(!q.exhaustive)for(const idx of indices){
        vision.check();
        // Substitute a nearby page if the scheduled sample is a blank/non-entry page.
        let current;
        for(const offset of [0,1,-1,2,-2,3,-3]){
          const i=idx+offset;if(i<0||i>=pages.length||used.has(i))continue;
          used.add(i);const p=pages[i];
          log(job,'Zeitindex: '+book.parish+' · '+book.title+' · Seite '+p.page);
          try{const c=await vision.context(book,p);if(c.hasEntries){current={i,c};break;}}
          catch(e){if(e instanceof BudgetError||e instanceof ApiError||job.controller.signal.aborted)throw e;job.stats.pageErrors++;job.warnings.push('Zeitindex Seite '+p.page+': '+e.message);break;}
        }
        if(current)anchors.push(current);
      }
      anchors.sort((a,b)=>a.i-b.i);job.stats.anchors+=anchors.length;
      const chosen=selectPages(pages,anchors,book,q);
      job.stats.heuristicallySkipped+=pages.length-chosen.length;
      log(job,'Eintragssuche: '+chosen.length+' von '+pages.length+' Seiten · '+book.title);
      for(const p of chosen){
        vision.check();log(job,'Prüfe '+book.parish+' · '+book.title+' · Seite '+p.page);
        let r;
        try{r=await vision.detail(book,p,q);}
        catch(e){if(e instanceof BudgetError||e instanceof ApiError||job.controller.signal.aborted)throw e;job.stats.pageErrors++;job.warnings.push('Seite '+p.page+' · '+book.title+': '+e.message);continue;}
        job.stats.scanned++;
        if(!r.readable){job.stats.unreadable++;continue;}
        for(const m of Array.isArray(r.matches)?r.matches:[]){
          if(!m||typeof m.name!=='string')continue;
          const validYear=Number.isInteger(m.year)&&m.year>=q.startYear&&m.year<=q.endYear;
          const confidence=['high','medium','low'].includes(m.confidence)?m.confidence:'low';
          const confirmed=m.match===true&&confidence==='high'&&validYear;
          const id=String(job.results.length+1), box=bbox(m.bbox);
          job.files.set(id,r.file);
          const rec={id,confirmed,confidence,reason:m.reason||'',date:m.date||'',year:m.year||null,name:m.name,partner:m.partner||'',parents:m.parents||'',place:m.place||'',occupation:m.occupation||'',witnesses:m.witnesses||'',other:m.other||'',transcription:m.transcription||'',bbox:box,page:p.page,book:book.title,signature:book.signature||'',parish:book.parish,sourceUrl:urlSafe(p.sourceUrl)||(()=>{try{const u=new URL(book.sourceUrl);u.searchParams.set('pg',p.page);return u.href;}catch{return null;}})(),imageUrl:'/api/finder/jobs/'+job.id+'/images/'+id};
          job.results.push(rec);if(confirmed)offered.push(rec);
        }
        if(offered.length&&q.stopOnMatch){job.status='found';log(job,'Ein wahrscheinlicher Treffer gefunden. Bitte Original prüfen.');return;}
      }
    }
    job.status=offered.length?'found':job.results.length?'candidates':job.stats.pageErrors||job.stats.unreadable||job.stats.missingBooks||job.stats.partialBooks||job.stats.heuristicallySkipped?'incomplete':'not-found';
    log(job,job.status==='not-found'?'Kein Treffer in den geprüften lokalen Scans.':job.status==='incomplete'?'Suche ohne sicheren Treffer; Abdeckung war eingeschränkt.':'Suche abgeschlossen.');
  }catch(e){job.status=job.controller.signal.aborted?'cancelled':e instanceof BudgetError?'budget-reached':'error';log(job,e.message);}
  finally{await vision.close();job.finishedAt=new Date().toISOString();}
}
function makeJob(id,q){
  return {id,query:q,status:'running',createdAt:new Date().toISOString(),progress:'Suche startet …',logs:[],warnings:[],results:[],parishes:[],locations:[],books:[],stats:{calls:0,inputTokens:0,outputTokens:0,estimatedUsd:0,unknownPricing:false,blank:0,cached:0,anchors:0,scanned:0,totalPages:0,heuristicallySkipped:0,pageErrors:0,unreadable:0,missingBooks:0,partialBooks:0},models:{context:CONTEXT_MODEL,detail:DETAIL_MODEL},files:new Map(),controller:new AbortController()};
}
module.exports={query,run,makeJob,selectPages};
