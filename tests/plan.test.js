const fs=require('fs'),vm=require('vm');
const root=require('path').join(__dirname,'..','public','js')+'/';
const store={};
global.window=global; global.localStorage={getItem:k=>store[k]??null,setItem:(k,v)=>{store[k]=String(v)},removeItem:k=>delete store[k]};
Object.defineProperty(global,'navigator',{value:{onLine:true,userAgent:'node',geolocation:{getCurrentPosition:(ok)=>ok({coords:{latitude:39.17,longitude:-0.34}})}},configurable:true});
global.document={addEventListener(){},createElement(){return{}},head:{},body:{}};
global.addEventListener=()=>{};global.dispatchEvent=()=>{};global.Event=class{};global.setInterval=()=>0;
global.crypto=require('crypto').webcrypto; global.AbortController=AbortController;
let osrmDown=false, photonCalls=0, osrmCalls=0, maxCoords=0;
const hash=s=>{let h=2166136261;for(const c of s){h^=c.charCodeAt(0);h=Math.imul(h,16777619)}return (h>>>0)/4294967296};
global.fetch=async(url)=>{
  const u=new URL(url);
  if(u.host==='photon.komoot.io'){photonCalls++;
    const q=u.searchParams.get('q'); const [a,b,c,d]=u.searchParams.get('bbox').split(',').map(Number);
    const first=q.split(',')[0].trim(); const m=first.match(/^(.*?)\s+(\d+\w?)$/); const street=m?m[1]:first, num=m?m[2]:undefined;
    const h1=hash(street+num), h2=hash(num+street);
    return {ok:true,json:async()=>({features:[{geometry:{coordinates:[a+(c-a)*(0.2+0.6*h1),b+(d-b)*(0.2+0.6*h2)]},properties:{street,housenumber:num,postcode:'46410'}}]})};
  }
  if(u.host==='router.project-osrm.org'){osrmCalls++; if(osrmDown) throw new Error('net');
    const co=u.pathname.split('/driving/')[1].split(';').map(s=>s.split(',').map(Number)); maxCoords=Math.max(maxCoords,co.length);
    const src=u.searchParams.get('sources').split(';').map(Number), dst=u.searchParams.get('destinations').split(';').map(Number);
    const hv=(A,B)=>{const R=6371000,r=Math.PI/180,dl=(B[1]-A[1])*r,dg=(B[0]-A[0])*r;const s=Math.sin(dl/2)**2+Math.cos(A[1]*r)*Math.cos(B[1]*r)*Math.sin(dg/2)**2;return 2*R*Math.asin(Math.sqrt(s))};
    return {ok:true,json:async()=>({code:'Ok',durations:src.map(i=>dst.map(k=>i===k?0:hv(co[i],co[k])/9*(1+0.4*hash(i+'>'+k))))})};
  }
  throw new Error('host '+u.host);
};
for(const f of ['core.js','supabase-client.js','geo-cache.js','routing-engine.js']) vm.runInThisContext(fs.readFileSync(root+f,'utf8'),{filename:f});
const T=global.TcGo; let fail=0; const ok=(c,m)=>{if(!c){fail++;console.log('FAIL',m)}else console.log('ok  ',m)};
(async()=>{
  const j=T.store.newJornada(); let seq=0;
  const streets=['Carrer de Sant Roc','Avinguda Espanya','Plaça Major','Camí Vell','Carrer Jaume I','Calle Doctor Fleming','Carrer Cullera','Calle Ciudad de Pamplona','Avenida del Puerto','Calle Mayor'];
  for(let i=0;i<60;i++){ const st=streets[i%10], n=1+Math.floor(i/10)*3;
    j.paquetes.push({id:T.util.uid(),codigo:'46410'+String(1000000+i).padStart(13,'0'),addr:st+', '+n+', 46410 Sueca',dest:i%7===0?'Laura':('Vecino'+i),tel:'',peso_kg:null,bulto:'normal',addedAt:++seq});}
  j.paquetes.push({id:T.util.uid(),codigo:'4641000000000099991',addr:'',dest:'',tel:'',addedAt:++seq,bulto:'normal'}); // sin dirección
  const t0=Date.now(); const meta=await T.route.plan(j,{mode:'full'}); console.log('plan ms',Date.now()-t0,'photon',photonCalls,'osrm',osrmCalls,'maxCoords',maxCoords,meta);
  ok(meta.mode==='osrm'&&!meta.warning,'OSRM ok sin aviso'); ok(maxCoords<=100,'peticiones OSRM ≤100 coordenadas');
  const nums=j.paradas.map(s=>s.num).sort((a,b)=>a-b);
  ok(nums.length===60&&nums[0]===1&&nums[59]===60,'numeración 1..60 sin la sin-dirección ('+nums.length+' paradas)');
  ok(T.model.noAddress(j).length===1,'sin dirección fuera de la numeración');
  const ord=T.model.sortedStops(j); let mono=true; for(let i=1;i<ord.length;i++) if(ord[i].saca<ord[i-1].saca) mono=false;
  ok(mono&&ord[0].saca===1&&ord[ord.length-1].saca===5,'sacas 1..5 consecutivas (tramos)');
  const contig=(o)=>{const seen=new Set();let last=null;for(const x of o){const k=x.key.split('|').slice(0,2).join('|');if(k!==last){if(seen.has(k))return false;seen.add(k);last=k;}}return true;};
  const numsIn=(o)=>{const g={};o.forEach(x=>{const k=x.key.split('|')[1];(g[k]=g[k]||[]).push(parseInt(x.key.split('|')[2]))});return Object.values(g).every(a=>a.every((v,i)=>i===0||v>a[i-1])||a.every((v,i)=>i===0||v<a[i-1]));};
  ok(contig(ord),'cada calle en fila (todos sus portales seguidos)');
  ok(numsIn(ord),'dentro de la calle, portales por número');
  const names=ord.map(s=>s.addr); const alpha=names.slice().sort(); ok(JSON.stringify(names)!==JSON.stringify(alpha),'orden NO alfabético');
  // segunda vez: todo en caché => 0 llamadas Photon
  photonCalls=0; await T.route.plan(j,{mode:'full'}); ok(photonCalls===0,'caché: 0 peticiones Photon al repetir');
  // escanear 3 y registrar etiqueta
  const keep={}; j.paradas.forEach(s=>keep[s.key]=s.num);
  const p0=j.paquetes[0]; p0.scanned=true; p0.labelAtScan={saca:T.model.label(j,p0).saca,parada:T.model.label(j,p0).parada};
  // alta posterior: paquete nuevo en calle nueva + asignar dirección a la sin-dirección => incremental
  const before=JSON.stringify(Object.fromEntries(j.paradas.map(s=>[s.key,[s.num,s.saca]])));
  const na=j.paquetes.find(p=>!p.addr);
  await T.route.assignAddress(j,na.id,'Carrer Nou de Prova 7, 46410',{});
  ok(!!na.stopKey,'sin-dirección ahora tiene parada');
  const after=Object.fromEntries(j.paradas.map(s=>[s.key,[s.num,s.saca]]));
  const beforeO=JSON.parse(before); ok(Object.keys(beforeO).every(k=>JSON.stringify(beforeO[k])===JSON.stringify(after[k])),'incremental NO renumera paradas existentes');
  ok(Math.max(...j.paradas.map(s=>s.num))===61,'nueva parada = número 61');
  ok(T.model.relabels(j).length===0,'sin reetiquetados tras incremental');
  // OSRM caído => aviso, nunca alfabético
  osrmDown=true; const m2=await T.route.plan(j,{mode:'full'}); 
  ok(m2.mode==='haversine'&&/sin tráfico/.test(m2.warning),'OSRM caído: aviso "Modo sin tráfico"');
  const names2=T.model.sortedStops(j).map(s=>s.addr); ok(JSON.stringify(names2)!==JSON.stringify(names2.slice().sort()),'fallback tampoco es alfabético');
  ok(contig(T.model.sortedStops(j)),'sin tráfico: calles también en fila');
  // caso real: 7 paquetes en Sequial mezclados + uno sin ubicar de la misma persona
  {
    const k=T.store.newJornada(); const P=(a,d)=>k.paquetes.push({id:T.util.uid(),codigo:'4641'+Math.random().toString().slice(2,17),addr:a,dest:d,tel:'',bulto:'normal'});
    [71,3,40,12,88,25,7].forEach((n,i)=>P('Carrer del Sequial, '+n+', 46410 Sueca','Vecino S'+i));
    ['Carrer de Sant Roc, 5','Avinguda Espanya, 20','Calle Mayor, 9','Carrer Cullera, 14','Plaça Major, 2'].forEach((a,i)=>P(a+', 46410 Sueca','Otro'+i));
    P('Carrer de Sant Roc, 5, 46410 Sueca','Ana Pérez'); P('Calle Inventada Xyz, 1, 46410 Sueca','Ana Pérez');
    const fetch0=global.fetch; global.fetch=async(u)=>{ if(/Inventada/.test(decodeURIComponent(u))) throw new Error('net'); return fetch0(u); };
    osrmDown=false; await T.route.plan(k,{mode:'full'}); global.fetch=fetch0;
    const o=T.model.sortedStops(k); const seqS=o.map((x,i)=>/sequial/i.test(x.key)?i:-1).filter(i=>i>=0);
    ok(seqS.length===7&&seqS[6]-seqS[0]===6,'Sequial: los 7 portales seguidos');
    const ia=o.findIndex(x=>/inventada/i.test(x.key)), ib=o.findIndex(x=>/sant roc/i.test(x.key));
    ok(k.paradas.find(x=>/inventada/i.test(x.key)).lat!=null || ia===ib+1,'misma persona sin ubicar va junto a su otra parada');
  }
  console.log('relabels tras recalcular:',T.model.relabels(j).length);
  // corrección por coordenadas
  const s0=j.paradas[0]; await T.route.correctStop(j,s0.key,'39.2016975, -0.3065477'); ok(s0.lat===39.2016975&&s0.conf==='manual'&&!s0.doubtful,'pegar lat,lng corrige el pin');
  ok(T.util.mapsUrl(s0.lat,s0.lng)==='https://www.google.com/maps/search/?api=1&query=39.2016975,-0.3065477','URL Google Maps por coordenadas');
  console.log(fail?fail+' FALLOS':'TODO OK'); process.exit(fail?1:0);
})();
