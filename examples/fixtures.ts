import { encodeChart, type Chart, type Trail } from '../src/format/trails.js';
import { encodeWorks, type Works } from '../src/format/works.js';
import { encodePermits, type PermitBook } from '../src/format/permits.js';
import type { Profile } from '../src/network/plan.js';

function edge(id:string,from:string,to:string,distance:number,extra:Partial<Trail>={}):Trail {
  return {id,from,to,distance,width:225,incline:20,surface:'paved',setting:'dry',oneway:false,...extra};
}

export const chart:Chart={
  edition:'bay-v1',
  vertices:[
    {id:'west',label:'西入口',x:0,y:0,kind:'gate'},
    {id:'fork',label:'岔路',x:10,y:0,kind:'junction'},
    {id:'east',label:'东入口',x:30,y:0,kind:'gate'},
    {id:'bench',label:'休息台',x:30,y:20,kind:'rest'},
    {id:'grove',label:'林边',x:13,y:20,kind:'junction'},
    {id:'island',label:'岛亭',x:40,y:0,kind:'rest'},
    {id:'remote',label:'备用入口',x:70,y:0,kind:'gate'},
  ],
  trails:[
    edge('ramp','west','fork',100),
    edge('bridge','fork','east',100,{setting:'bridge',surface:'boardwalk'}),
    edge('shore','fork','grove',140,{setting:'shore',surface:'gravel'}),
    edge('bend','grove','bench',130,{incline:28}),
    edge('board','bench','east',80),
    edge('timed','east','island',90,{oneway:true,setting:'bridge'}),
  ],
};

export const profile:Profile={
  name:'visitor',minWidth:150,maxIncline:45,surfaces:['paved','gravel','boardwalk'],bridge:true,
};
export const firm:Profile={...profile,name:'firm',surfaces:['paved','boardwalk'],minWidth:185};
export const works:Works={
  edition:'bay-v1',name:'repair',
  orders:[
    {id:'bridge-fix',trail:'bridge',start:10,until:20,action:'close',width:0,note:'桥面临时养护'},
    {id:'bend-fence',trail:'bend',start:13,until:16,action:'narrow',width:130,note:'围栏占用净宽'},
  ],
};

export const chartFile=()=>encodeChart(chart);
export const workFile=()=>encodeWorks(works);

/** Single-person inspection profile: narrow channel and modest slope allowed. */
export const ranger:Profile={
  name:'ranger',minWidth:90,maxIncline:45,surfaces:['paved','gravel','boardwalk'],bridge:true,
};

/**
 * Bridge single-person channel permits for the pq-20261209-008-004 scenario.
 * At observation minute 14: the west/fork -> east release is valid and unused;
 * the east -> fork return release has expired (half-open until 14) and was
 * already consumed by ranger-02 at minute 11; the regular pass only points
 * fork -> east and is single-use.
 */
export const permits:PermitBook={
  edition:'bay-v1',
  name:'bridge-channel',
  permits:[
    {id:'out-release',trail:'bridge',from:'fork',to:'east',start:10,until:20,kind:'release',
      uses:1,holder:'ranger-04',note:'去程单人巡查放行许可'},
    {id:'back-release',trail:'bridge',from:'east',to:'fork',start:10,until:14,kind:'release',
      uses:1,holder:'ranger-04',note:'回程独立放行，交班前到期'},
    {id:'regular-pass',trail:'bridge',from:'fork',to:'east',start:0,until:1_000_000,kind:'regular',
      uses:1,holder:'ranger-04',note:'常规通行证，全程只能使用一次'},
  ],
  usages:[
    {permit:'back-release',inspector:'ranger-02',minute:11,slip:'',note:'上一班回程已实际消耗'},
  ],
};

export const permitFile=()=>encodePermits(permits);

/** Duty officer handover record that agrees with the archive at minute 14. */
export const handoverRecord={
  at:14,name:'shift-handover-14',recordedBy:'duty-officer',
  remaining:{'out-release':1,'back-release':0,'regular-pass':1},
};

/** A handover record that wrongly keeps the spent return permit on the books. */
export const staleHandoverRecord={
  at:14,name:'shift-handover-stale',recordedBy:'duty-officer',
  remaining:{'out-release':1,'back-release':1,'regular-pass':1},
};

/** Issuance-only archive used by the historical mark/check rehearsal at minute 11. */
export const historyPermits:PermitBook={
  edition:'bay-v1',
  name:'bridge-history',
  permits:[
    {id:'hist-out',trail:'bridge',from:'fork',to:'east',start:0,until:30,kind:'release',
      uses:1,holder:'ranger-04',note:'以往巡检当时的去程许可'},
  ],
  usages:[],
};

export const historyPermitFile=()=>encodePermits(historyPermits);
