const fs = require('node:fs/promises');
const path = require('node:path');
const ROOT = path.resolve(__dirname, '..');
const DATA = path.resolve(process.env.FINDER_DATA_DIR || path.join(ROOT, 'finder-data'));
const DOWNLOADS = path.join(ROOT, 'downloads');
const norm = value => String(value || '').normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().replace(/ß/g, 'ss').replace(/[^a-z0-9]+/g, ' ').trim();
const str = value => String(value || '').trim();
const coordinates = p => p && p.lat != null && p.lon != null && Number.isFinite(+p.lat) && Number.isFinite(+p.lon) && Math.abs(+p.lat) <= 90 && Math.abs(+p.lon) <= 180;
const year = s => +(String(s || '').match(/\b(1[0-9]{3}|20[0-9]{2})\b/) || [])[0] || null;
function kinds(s) {
  const x = norm(s);
  const a = [];
  if (/tauf|geburt|bapt|nati|nator|birth|krst|christen|krest|urodzen|rojen/.test(x)) a.push('birth');
  if (/trau|heirat|ehe|copul|kopul|matrimon|coniug|conjug|marri|hochzeit|verehe|porok|spons|malzen|vencan/.test(x)) a.push('marriage');
  if (/sterb|tod|beerdig|begr[aä]b|begr[aä]bn|mort|defunct|burial|death|obit|sepult|umrl|zgon|umr|funer/.test(x)) a.push('death');
  return a;
}
async function readJson(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch(e) { if (e.code === 'ENOENT') return fallback; throw e; }
}
async function safeFile(root, relative) {
  if (typeof relative !== 'string' || path.isAbsolute(relative) || !/\.(jpe?g|png|webp)$/i.test(relative)) throw Error('Ungültiger Bildpfad.');
  const realRoot = await fs.realpath(root);
  const real = await fs.realpath(path.resolve(root, relative));
  if (!real.startsWith(realRoot + path.sep)) throw Error('Bild liegt außerhalb des Datenordners.');
  return real;
}
function urlSafe(s) { try { const u = new URL(s); return /^https?:$/.test(u.protocol) ? u.href : null; } catch { return null; } }
function distance(a,b) {
  if (!coordinates(a) || !coordinates(b)) return null;
  const r = Math.PI / 180, dLat = (b.lat-a.lat)*r, dLon=(b.lon-a.lon)*r;
  const h = Math.sin(dLat/2)**2 + Math.cos(a.lat*r)*Math.cos(b.lat*r)*Math.sin(dLon/2)**2;
  return 6371*2*Math.asin(Math.sqrt(Math.min(1,h)));
}
function parishNames(p) { return [p.name, ...(Array.isArray(p.aliases)?p.aliases:[]), ...(Array.isArray(p.villages)?p.villages:[])].map(norm).filter(Boolean); }
async function loadCatalog() {
  const input = await readJson(path.join(DATA,'catalog.json'), {parishes:[]});
  if (!Array.isArray(input.parishes)) throw Error('catalog.json: parishes muss eine Liste sein.');
  const parishes = input.parishes.map((p,i)=>({...p,id:str(p.id)||'parish-'+i,name:str(p.name),url:urlSafe(p.url),books:(Array.isArray(p.books)?p.books:[]).map((b,j)=>({...b,id:str(b.id)||'book-'+j, title:str(b.title||b.signature), parishId:str(p.id)||'parish-'+i, sourceUrl:urlSafe(b.sourceUrl), root:DATA, pages:Array.isArray(b.pages)?b.pages:[]}))}));
  // Existing scraper data can be searched without re-downloading images.
  const entries = await fs.readdir(DOWNLOADS,{withFileTypes:true}).catch(e=>{if(e.code==='ENOENT')return [];throw e});
  for (const dir of entries.filter(d=>d.isDirectory())) {
    const root=path.join(DOWNLOADS,dir.name);
    const db=await readJson(path.join(root,'database.json'),null);
    if (!db || !Array.isArray(db.pages)) continue;
    const m=db.metadata||{}, name=str(m.pfarreOrt)||str(db.bookName)||dir.name;
    let p=parishes.find(x=>norm(x.name)===norm(name));
    if(!p) {p={id:'legacy-'+dir.name,name,aliases:[],books:[]};parishes.push(p);}
    p.books.push({id:'legacy-'+dir.name,parishId:p.id,title:[m.signatur||db.bookName,m.buchtyp].filter(Boolean).join(' · '),signature:m.signatur||dir.name, type:m.buchtyp,startYear:year(m.datumVon),endYear:year(m.datumBis),sourceUrl:urlSafe(db.baseUrl),root,pages:db.pages.map(v=>({...v,page:+v.page,file:v.relativePath,sourceUrl:urlSafe(v.sourceUrl)}))});
  }
  return parishes;
}
async function govGet(endpoint, args, json=true, signal) {
  const u=new URL('https://gov.genealogy.net/api/'+endpoint);
  for(const [k,v] of Object.entries(args||{})) u.searchParams.set(k,v);
  const res=await fetch(u,{headers:{accept:json?'application/json':'text/plain'},signal:signal?AbortSignal.any([signal,AbortSignal.timeout(10000)]):AbortSignal.timeout(10000)});
  if(!res.ok) throw Error('GOV HTTP '+res.status);
  return json?res.json():res.text();
}
const govId = x => typeof x==='string'?x:(x?.id||x?.itemId||x?.govId||x?.identifier);
function govList(x) { return Array.isArray(x)?x:(Array.isArray(x?.items)?x.items:Array.isArray(x?.objects)?x.objects:x&&govId(x)?[x]:[]); }
async function resolveGov(place, start, end, signal) {
  const query=place.split(',')[0].trim();
  const raw=await govGet('searchByNameAndType',{placename:query},true,signal);
  const out=[];
  const ids=[...new Set(govList(raw).map(govId).filter(x=>typeof x==='string'&&/^[\w-]+$/.test(x)))];
  // Never silently pick the first identically named village.
  const selected=ids.slice(0,8);
  for(const id of selected) {
    if(signal?.aborted) throw Error('Abgebrochen');
    let name=query, lat=null, lon=null, parents=[];
    try { name=(await govGet('name/'+encodeURIComponent(id),{},false,signal)).trim()||query; }catch{}
    try { const [x,y]=(await govGet('position/'+encodeURIComponent(id),{},false,signal)).trim().split(',').map(Number); if(Number.isFinite(x)&&Number.isFinite(y)) {lon=x;lat=y;} }catch{}
    for(const y of new Set([start,end])) {
      try {
        const julianDate=Math.floor(Date.UTC(y,6,1)/86400000)+2440588;
        const found=govList(await govGet('getParentObject',{itemId:id,types:'29,42',julianDate},true,signal));
        for(const parent of found) {
          const pid=govId(parent);if(!pid||parents.some(p=>p.id===pid))continue;
          const pn=(await govGet('name/'+encodeURIComponent(pid),{},false,signal)).trim();
          parents.push({id:pid,name:pn,url:'https://gov.genealogy.net/item/show/'+encodeURIComponent(pid)});
        }
      } catch {}
    }
    out.push({id,name,lat,lon,parents,source:'GOV · CC BY-SA 4.0',url:'https://gov.genealogy.net/item/show/'+encodeURIComponent(id)});
  }
  return {places:out,truncated:ids.length>selected.length};
}
function rankedParishes(parishes, q, places) {
  const names=[norm(q.place),norm(q.place.split(',')[0])];
  const parentNames=places.flatMap(p=>p.parents||[]).map(p=>norm(p.name));
  const coords=coordinates(q)?[q]:places.filter(coordinates);
  return parishes.map(p=>{
    const pn=parishNames(p), historical=pn.some(n=>parentNames.includes(n)) || (p.govId && places.some(g=>g.parents?.some(v=>v.id===p.govId)));
    const exact=pn.some(n=>names.includes(n));
    const ds=coords.map(c=>distance(c,p)).filter(Number.isFinite);
    const km=ds.length?Math.min(...ds):null;
    const score=(historical?2000:0)+(exact?1000:0)+(km!==null?Math.max(0,100-km):0);
    return {p,score,km,historical,exact};
  }).filter(x=>x.historical||x.exact||(x.km!==null&&x.km<=q.radiusKm)).sort((a,b)=>b.score-a.score||(a.km??999999)-(b.km??999999));
}
function candidateBooks(ranked,q) {
  const result=[];
  for(const entry of ranked.slice(0,q.maxParishes)) {
    const local=entry.p.books.map(b=>{
      const types=kinds([b.type,b.title,b.signature].join(' '));
      const start=year(b.startYear)||year(b.dateFrom), end=year(b.endYear)||year(b.dateTo);
      return {...b,types,start,end,parish:entry.p.name,parishUrl:entry.p.url||null,distanceKm:entry.km,parishReason:entry.historical?'GOV-Zugehörigkeit':entry.exact?'Ortsname / Filiale':'Umkreis'};
    }).filter(b=>(!b.types.length||b.types.includes(q.type))&&(!b.start||b.start<=q.endYear)&&(!b.end||b.end>=q.startYear)).sort((a,b)=>(a.types.length===1?0:a.types.length?1:2)-(b.types.length===1?0:b.types.length?1:2));
    result.push(...local);
  }
  return result;
}
module.exports={ROOT,DATA,DOWNLOADS,loadCatalog,resolveGov,rankedParishes,candidateBooks,safeFile,urlSafe,kinds,year,readJson,coordinates};
