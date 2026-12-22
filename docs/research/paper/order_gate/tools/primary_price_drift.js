const fs=require("fs"),path=require("path");const run=process.argv[2];
for(const b of [1,2,3]){const B=path.join(run,"boot-"+b);const w=path.join(B,"witness",fs.readdirSync(path.join(B,"witness")).filter(d=>d.startsWith("r")).sort().pop());
const chain=fs.readFileSync(path.join(B,"order_chain.jsonl"),"utf8").split(/\r?\n/).filter(Boolean).map(JSON.parse);const pref=chain.find(r=>r.client_order_id).client_order_id.slice(0,13);
const pol=fs.readFileSync(path.join(B,"gate.log"),"utf8").match(/pref=(\d{5,});/);const P=Number(pol[1])/100;
const ords=new Map();const trs=new Map();for(const f of fs.readdirSync(w)){if(/^allOrders-BTCUSDT-\d+\.json$/.test(f))for(const o of JSON.parse(fs.readFileSync(path.join(w,f),"utf8")))ords.set(o.orderId,o);if(/^myTrades-BTCUSDT-\d+\.json$/.test(f))for(const t of JSON.parse(fs.readFileSync(path.join(w,f),"utf8")))trs.set(t.id,t);}
const own=new Set([...ords.values()].filter(o=>o.clientOrderId.startsWith(pref)).map(o=>o.orderId));const t=[...trs.values()].filter(x=>own.has(x.orderId)).sort((a,c)=>a.time-c.time);const pr=t.map(x=>Number(x.price));
const relay=fs.readFileSync(path.join(B,"relay.jsonl"),"utf8").split(/\r?\n/).filter(l=>l.includes("avgPrice")&&l.includes('"ex_resp"')).map(JSON.parse).filter(x=>x.status===200).map(x=>Number(JSON.parse(x.body).price));
console.log("boot",b,"p_ref",P,"avgPrice reads",relay.length,relay.map(v=>(v/P).toFixed(4)).join(","),"own fills",t.length,"fill price/p_ref min",(Math.min(...pr)/P).toFixed(4),"max",(Math.max(...pr)/P).toFixed(4),"first",(pr[0]/P).toFixed(4),"last",(pr[pr.length-1]/P).toFixed(4));}
