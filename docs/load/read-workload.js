import http from 'k6/http';
import {check, sleep} from 'k6';
import {SharedArray} from 'k6/data';
import exec from 'k6/execution';
import {Rate} from 'k6/metrics';

const role = __ENV.ROLE || 'fullstack';
const target = (__ENV.TARGET || 'http://127.0.0.1:8080').replace(/\/$/, '');
const profile = __ENV.PROFILE || 'baseline';
if (!['fullstack','mobile'].includes(role) || !['baseline','full','arrival','arrival-capacity'].includes(profile)) throw new Error('Invalid ROLE or PROFILE');
const addresses = new SharedArray('addresses', () => JSON.parse(open('./accounts.json')));
const correct = new Rate('semantic_correctness');
const openModel = profile.startsWith('arrival');
const rate = Number(__ENV.RATE || (profile==='arrival-capacity' ? 2000 : 100));
const stages = profile==='full' ? [
  {duration:'30s',target:100},{duration:'60s',target:100},
  {duration:'60s',target:1000},{duration:'60s',target:1000},
  {duration:'120s',target:10000},{duration:'120s',target:10000},
  {duration:'30s',target:0}
] : [{duration:'10s',target:100},{duration:'60s',target:100},{duration:'10s',target:0}];
export const options = {
  scenarios: {reads: openModel ? {
    executor:'constant-arrival-rate',rate,timeUnit:'1s',duration:'60s',
    preAllocatedVUs:Number(__ENV.PRE_VUS || 200),maxVUs:Number(__ENV.MAX_VUS || 2000),gracefulStop:'10s'
  } : {executor:'ramping-vus',startVUs:0,stages,gracefulRampDown:'10s',gracefulStop:'10s'}},
  thresholds: {
    semantic_correctness:['rate==1'],
    ...(profile==='baseline' ? {
      'http_req_duration{phase:steady-100}':['p(95)<=300','p(99)<=1000'],
      'http_req_failed{phase:steady-100}':['rate<0.01']
    } : {})
  }
};
function phase() {
  if(openModel)return 'arrival';
  const t=(Date.now()-exec.scenario.startTime)/1000;
  if(profile==='baseline')return t>=10&&t<70?'steady-100':'ramp';
  if(t>=30&&t<90)return 'steady-100';
  if(t>=150&&t<210)return 'steady-1000';
  if(t>=330&&t<450)return 'steady-10000';
  return 'ramp';
}
export default function () {
  // Unique identities in the closed 10,000-VU run. For distributed runs supply disjoint ID_OFFSET ranges.
  const n=(exec.vu.idInTest-1+Number(__ENV.ID_OFFSET||0))%10000;
  const history=(exec.vu.iterationInScenario%5)!==4;
  const user='load-user-'+String(n).padStart(5,'0');
  const addr=addresses[n];
  const path=role==='mobile' ? (history?'/v1/history?limit=50':'/v1/account') :
    '/v1/accounts/'+addr+(history?'/history?limit=50':'');
  const tags={endpoint:history?'history':'account',phase:phase()};
  const headers=role==='mobile'?{Authorization:'Bearer lab-'+user}:{};
  const r=http.get(target+path,{headers,tags,timeout:'5s'});
  let valid=false;
  try {
    const b=r.json();
    valid=r.status===200;
    if(history){
      valid=valid&&Array.isArray(b.items)&&b.items.length>0&&b.items.length<=50&&
        new Set(b.items.map(x=>x.id)).size===b.items.length;
      if(role==='mobile')valid=valid&&b.userId===user&&b.items.every(x=>x.id.startsWith(user+':'));
      else valid=valid&&b.items.every(x=>x.owner.toLowerCase()===addr);
    } else if(role==='mobile')valid=valid&&b.userId===user&&b.balanceUnits==='1000000000000';
    else valid=valid&&b.address.toLowerCase()===addr&&b.balanceWei==='10000000'&&b.nonce==='0';
  } catch (_) {valid=false;}
  correct.add(valid,tags);
  check(r,{'status 200 and correct identity/data':()=>valid},tags);
  if(!openModel) {
    // Deterministic pseudo-jitter in [4,6), unique per VU and iteration.
    const x=((n+1)*1103515245+(exec.vu.iterationInScenario+1)*12345)>>>0;
    sleep(4+(x%2000)/1000);
  }
}
