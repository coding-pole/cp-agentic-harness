import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {renderChangeList,renderChangeDetail,renderDocument,renderGitList,renderProduct,renderProductDocument,renderReleases,renderRelease,renderBacklog,renderTicket,filterBacklog,renderMarkdown,trackerNote,timeAgo,applyViewState,shouldHold,startLive,liveLabel} from '../app.mjs';

test('change list groups blocker and CI wait by recorded owner and escapes untrusted content',()=>{
  const html=renderChangeList({changes:[
    {id:'delivery',title:'Need <format>',status:'blocked',blocker:{owner:'Operator',detail:'Choose <csv>',resolution:'Approve CSV'}},
    {id:'ci-wait',title:'CI run',status:'waiting',blocker:{owner:'CI',detail:'Build pending'}},
    {id:'plain',title:'Normal',status:'in-progress'}
  ]});
  assert.match(html,/<h3>Operator<\/h3>/);
  assert.match(html,/<h3>CI<\/h3>/);
  assert.equal((html.match(/CI run/g)||[]).length,2); // attention card and all-changes row
  assert.match(html,/Need &lt;format&gt;/);
  assert.doesNotMatch(html,/<format>/);
  assert.match(html,/Clears when: Approve CSV/);
  const grouped=renderChangeList({changes:[{id:'decision',title:'Question',status:'blocked',blocker:{owner:'Operator',code:'ci-lookalike',detail:'Blocker fallback',resolution:'Clear the blocker'},decision:{owner:'Operator',question:'Decision question',resolution:'Generic answer prompt'}}]});
  assert.match(grouped,/<h3>Operator<\/h3>/);
  assert.doesNotMatch(grouped,/<h3>CI<\/h3>/);
  assert.match(grouped,/Decision question/);
  const detail=renderChangeDetail({id:'decision',blocker:{owner:'Operator',detail:'Blocker fallback',resolution:'Canonical clearedBy'},decision:{owner:'Operator',question:'Decision question',resolution:'Generic answer prompt'}});
  assert.match(detail,/Clears when: Canonical clearedBy/);
});

test('change detail renders immediate edges, acceptance evidence, attempts and approved links',()=>{
  const html=renderChangeDetail({id:'delivery',title:'Delivery',stage:'blocked',blocker:{owner:'Operator',detail:'Choose format?',resolution:'Approve format'},prerequisites:[{label:'foundation',changeId:'foundation',status:'done'}],dependents:[{label:'external follow-up',status:'unknown'}],acceptance:[{id:'AC-1',criterion:'CSV exports',status:'passing',plan:{step:'P1',check:'csv test',expected:'download'},evidence:[{label:'QA',status:'missing-screenshot',detail:'No image',documentId:'evidence/qa.png'}]}],attempts:[{step:'P1 attempt 1',status:'failed',summary:'Guard stopped',timestamp:'2026-01-01'},{step:'P1 attempt 2',status:'passed',summary:'Retry completed'}],checkpoint:'abc123',documents:[{id:'handoff/prd.md',title:'PRD',role:'approved',revision:'r1'}],worktreeId:'tree-1'});
  for(const text of ['Choose format?','Approve format','foundation','external follow-up','AC-1','csv test','missing-screenshot','P1 attempt 1','Retry completed','abc123','approved','View file changes'])assert.ok(html.includes(text),`expected ${text}`);
  assert.match(html,/#document\/handoff%2Fprd.md/);
  assert.match(html,/#git\/tree-1\/status/);
});

const ticket=(o={})=>({ref:'files:MVP-1',key:'MVP-1',title:'Cancel <order>',release:'mvp',epic:'E-1',status:'ready',readiness:{state:'ready'},dependencies:[],blocked:false,blockedBy:[],run:null,runs:[],eligibility:{eligible:false,code:null,reasons:[]},...o});

test('the Product view lists documents with state, warnings, pending changes and planning, and escapes text',()=>{
  const html=renderProduct({documents:[
    {path:'context/product/prd.md',kind:'prd',version:2,status:'accepted',changedSinceAccepted:false,warnings:[]},
    {path:'context/product/nfr.md',kind:'nfr',version:1,status:'accepted',changedSinceAccepted:true,warnings:['target <missing>']},
    {path:'context/tech/architecture.md',kind:'architecture',version:1,status:'draft',changedSinceAccepted:false,warnings:[]}]},
    {planning:[{release:'r2',kind:'release',context:'brownfield',stage:'release',documents:[{doc:'prd',path:'context/product/prd.md',state:'accepted'}],backlog:{state:'missing',published:0},questions:[{id:'PQ-1',text:'Partial <refunds>?',status:'open',blocking:true,recommendedAnswer:'No'}]}],
      docChanges:[{id:'D1',doc:'release',section:'Constraints',status:'proposed',reason:'Slow payments',target:'context/product/releases/mvp.md',changeId:'delivery'},{id:'D2',status:'approved'}]});
  assert.match(html,/<h1>Product<\/h1>/);
  assert.match(html,/href="#document\/context%2Fproduct%2Fprd\.md"/);
  assert.match(html,/changed since accepted/);
  assert.match(html,/1 warning/);
  assert.match(html,/target &lt;missing&gt;/);
  assert.doesNotMatch(html,/<missing>|<refunds>/);
  assert.match(html,/Document changes waiting for a decision[\s\S]*D1/);
  assert.doesNotMatch(html,/D2/);
  assert.match(html,/Planning r2[\s\S]*PQ-1[\s\S]*blocking/);
  assert.match(renderProduct({documents:[]},{}),/No product documents yet/);
});

test('a product document page renders Markdown safely beside its history',()=>{
  const html=renderProductDocument({path:'context/product/prd.md',kind:'prd',title:'Vision',version:2,status:'accepted',changedSinceAccepted:true,warnings:[],
    content:'## Goal\n\nShip **fast** <script>alert(1)</script> and [docs](https://example.test/a?b=1&c=2) or [file](../x.md).\n\n- one\n- two\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n```\n<b>code</b>\n```\n',
    history:[{version:1,date:'2026-11-20',change:'Initial draft',byChange:'planning:mvp',adrs:[]},{version:2,date:'2026-11-24',change:'Narrowed',byChange:'groom:files:MVP-2',adrs:['ADR-0001']}],revision:'sha256:abc',acceptedRevision:'sha256:abd'});
  assert.match(html,/<h3>Goal<\/h3>/);
  assert.match(html,/<strong>fast<\/strong>/);
  assert.match(html,/&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html,/<script>/);
  assert.match(html,/<a href="https:\/\/example\.test\/a\?b=1&amp;c=2" rel="noopener noreferrer">docs<\/a>/);
  assert.doesNotMatch(html,/href="\.\.\/x\.md"/);
  assert.match(html,/<ul><li>one<\/li><li>two<\/li><\/ul>/);
  assert.match(html,/<table class="md-table">[\s\S]*<td>1<\/td>/);
  assert.match(html,/<pre class="pre">&lt;b&gt;code&lt;\/b&gt;<\/pre>/);
  assert.match(html,/History[\s\S]*v1[\s\S]*Initial draft[\s\S]*ADR-0001/);
  assert.match(html,/edited after it was accepted/);
  assert.doesNotMatch(renderMarkdown('<img src=x onerror=alert(1)> `<i>`'),/<img|<i>/);
});

test('the Releases view and a release page show epics in order with tickets, progress and links',()=>{
  const progress={total:3,done:1,inProgress:1,inReview:0,ready:1,draft:0,percent:33};
  const release={id:'mvp',title:'MVP <one>',kind:'mvp',path:'context/product/releases/mvp.md',status:'accepted',version:1,changedSinceAccepted:false,goal:'Cancel orders',successCriteria:['80% self-service'],progress,planningStage:null,
    epics:[{id:'E-1',title:'Cancel',outcome:'Cancel alone',order:1,dependsOn:[],capabilities:['Cancel action'],status:'in-progress',progress,tickets:[ticket({status:'in-progress',run:{changeId:'delivery',stage:'implementing',status:'active'}}),ticket({ref:'files:MVP-2',key:'MVP-2',title:'Second',eligibility:{eligible:true}})]},
      {id:'E-2',title:'Notify',outcome:'',order:2,dependsOn:['E-1'],capabilities:[],status:'draft',progress:{total:0},tickets:[]}],
    unassigned:[ticket({ref:'files:MVP-9',key:'MVP-9',title:'Loose',epic:null})]};
  const list=renderReleases({releases:[release],tracker:{source:'files'}},{});
  assert.match(list,/href="#release\/mvp"/);
  assert.match(list,/1 of 3 done · 1 in progress/);
  assert.match(list,/MVP &lt;one&gt;/);
  const page=renderRelease({release,tracker:{source:'files'},diagnostics:[]},{planning:[{release:'mvp',kind:'mvp',context:'greenfield',stage:'frozen',documents:[],backlog:{state:'accepted',published:3},questions:[]}]});
  assert.ok(page.indexOf('E-1 · Cancel')<page.indexOf('E-2 · Notify'));
  assert.match(page,/80% self-service/);
  assert.match(page,/<progress aria-label="Release progress" value="1" max="3">/);
  assert.match(page,/depends on E-1/);
  assert.match(page,/href="#ticket\/files%3AMVP-1"/);
  assert.match(page,/href="#change\/delivery">Run delivery/);
  assert.match(page,/Eligible now/);
  assert.match(page,/Tickets without an epic[\s\S]*Loose/);
  assert.match(page,/No tickets in this epic yet/);
  assert.match(page,/Planning mvp/);
  assert.match(renderRelease({release:null}),/Release not found/);
  assert.match(renderReleases({releases:[]},{}),/No releases yet/);
});

test('the Backlog view filters by state, keeps the totals and marks what is eligible now',()=>{
  const tickets=[
    ticket({key:'A',ref:'files:A',status:'ready',eligibility:{eligible:true}}),
    ticket({key:'B',ref:'files:B',status:'draft',readiness:{state:'no-record'}}),
    ticket({key:'C',ref:'files:C',status:'draft',readiness:{state:'changed-since-ready'}}),
    ticket({key:'D',ref:'files:D',status:'ready',blocked:true,blockedBy:['files:A']}),
    ticket({key:'E',ref:'files:E',status:'in-progress',run:{changeId:'delivery'},runs:[{changeId:'delivery',stage:'implementing',status:'active'}]}),
    ticket({key:'F',ref:'files:F',status:'in-review'})];
  const keys=filter=>filterBacklog(tickets,filter).map(t=>t.key).join('');
  assert.equal(keys('all'),'ABCDEF');
  assert.equal(keys('ready'),'AD');
  assert.equal(keys('draft'),'BC');
  assert.equal(keys('changed'),'C');
  assert.equal(keys('blocked'),'D');
  assert.equal(keys('in-progress'),'E');
  assert.equal(keys('in-review'),'F');
  assert.equal(keys('eligible'),'A');
  assert.equal(keys('nonsense'),'ABCDEF');
  const html=renderBacklog({tickets,parallel:{maxActiveRuns:3,activeRuns:2},tracker:{source:'files'}},'blocked');
  assert.match(html,/2 of 3 parallel runs active/);
  assert.match(html,/<a href="#backlog\/blocked" aria-current="page">Blocked <span class="subtle">1<\/span>/);
  assert.match(html,/<a href="#backlog\/ready" >Ready <span class="subtle">2<\/span>/);
  assert.match(html,/blocked/);
  assert.doesNotMatch(html,/Eligible now<\/span><\/article>/);
  const all=renderBacklog({tickets,tracker:{source:'files'}});
  assert.match(all,/Eligible now/);
  assert.match(all,/changed since ready/);
  assert.match(all,/href="#change\/delivery">Run delivery/);
  assert.match(all,/id="change-filter"/);
  assert.match(renderBacklog({tickets:[]}),/The backlog is empty/);
  assert.match(renderBacklog({tickets},'in-review').replace(/\s+/g,' '),/F/);
  assert.match(renderBacklog({tickets:[ticket()]},'blocked'),/No tickets match this filter/);
  assert.match(renderTicket({tickets,tracker:{source:'files'}},'files:E'),/href="#change\/delivery"/);
  assert.match(renderTicket({tickets},'files:none'),/Ticket not found/);
});

test('a cached backlog says how old it is, and a missing cache says what to ask for',()=>{
  const now=Date.parse('2026-11-27T12:00:00Z');
  assert.match(trackerNote({source:'cache',kind:'github',missing:true,say:'No cache yet: ask the agent to refresh the backlog.'},now),/No cache yet: ask the agent to refresh the backlog/);
  assert.match(trackerNote({source:'cache',kind:'linear',missing:false,fetchedAt:'2026-11-27T10:00:00Z'},now),/linear tickets · cached 2 h ago/);
  assert.equal(trackerNote({source:'files'},now),'');
  assert.equal(timeAgo('2026-11-27T11:59:50Z',now),'just now');
  assert.equal(timeAgo('2026-11-27T11:30:00Z',now),'30 min ago');
  assert.equal(timeAgo('2026-11-20T12:00:00Z',now),'7 days ago');
  assert.match(renderBacklog({tickets:[],tracker:{source:'cache',kind:'github',missing:true,say:'No cache yet: ask the agent to refresh the backlog.'}}),/No cache yet/);
});

test('catalog documents still render with a comparison, as escaped content',()=>{
  const html=renderDocument({id:'approved',title:'Approved',role:'approved',counterpartId:'current',content:'Keep <safe>.'},{id:'current',title:'Current',role:'current',content:'Keep <safe>!'},true);
  assert.match(html,/Showing comparison/);
  assert.match(html,/− Keep &lt;safe&gt;\./);
  assert.match(html,/[+] Keep &lt;safe&gt;!/);
  assert.doesNotMatch(html,/<safe>/);
  assert.match(renderDocument({id:'draft',role:'draft',counterpartId:'missing',content:'Draft text'},null,true),/Approved copy unavailable/);
});


test('Git view distinguishes absent registration, unavailable tree, clean tree, and untracked entries',()=>{
  assert.match(renderGitList({worktrees:[]},'', 'status',null),/No worktrees are registered/);
  assert.match(renderGitList({worktrees:[{id:'gone',path:'/gone',available:false}]},'gone','status',{available:false,message:'Removed'}),/Removed/);
  assert.match(renderGitList({worktrees:[{id:'main',path:'/main',primary:true,available:true}]},'main','status',{available:true,entries:[]}),/Working tree is clean/);
  assert.match(renderGitList({worktrees:[{id:'main',path:'/main'}]},'main','status',{available:true,entries:[{path:'new file.txt',index:'?',worktree:'?'}]}),/new file\.txt/);
});

test('entry point uses external CSS and JavaScript with a restrictive CSP',async()=>{
  const html=await readFile(new URL('../index.html',import.meta.url),'utf8');
  assert.match(html,/script-src 'self'/);
  assert.match(html,/style-src 'self'/);
  assert.match(html,/<script type="module" src="\/app\.mjs"><\/script>/);
  assert.match(html,/<link rel="stylesheet" href="\/styles\.css">/);
  assert.doesNotMatch(html,/<script[^>]*>[^<]/);
});

test('re-render keeps the filter value and the open details by key',()=>{
  const list=renderChangeList({changes:[{id:'a',title:'Alpha',status:'active'}]});
  const kept=applyViewState(list,{filter:'al"pha <x>'});
  assert.match(kept,/id="change-filter" value="al&quot;pha &lt;x&gt;"/);
  const detail=renderChangeDetail({id:'d',title:'D',attempts:[{id:'a1',step:'P1',status:'failed'},{id:'a2',step:'P2',status:'passed'}]});
  const reopened=applyViewState(detail,{open:['attempt:a2']});
  assert.equal((reopened.match(/<details[^>]* open>/g)||[]).length,1);
  assert.match(reopened,/data-key="attempt:a2"[^>]* open>/);
  assert.equal(applyViewState(reopened,{open:['attempt:a2']}),reopened); // never doubles the attribute
  assert.equal(applyViewState(detail,{}),detail);
});

test('re-render is held while typing, composing or selecting',()=>{
  assert.equal(shouldHold({activeTag:'INPUT',lastInputAt:1000,now:1500}),true);
  assert.equal(shouldHold({activeTag:'INPUT',lastInputAt:1000,now:3000}),false);
  assert.equal(shouldHold({activeTag:'BODY',lastInputAt:1000,now:1100}),false);
  assert.equal(shouldHold({composing:true}),true);
  assert.equal(shouldHold({hasSelection:true}),true);
});

test('live polling baselines silently, re-renders on change and keeps a held refresh pending',async()=>{
  const versions=['v1','v1','v2','v2','v2'];let held=true,changes=0;
  const live=startLive({fetchVersion:async()=>versions.shift(),onChange:()=>{changes++},isHeld:()=>held,intervalMs:1e9});
  await live.poll();assert.equal(changes,0);
  await live.poll();assert.equal(changes,0);
  await live.poll();assert.equal(changes,0); // changed but held
  held=false;await live.poll();assert.equal(changes,1); // applied once idle
  await live.poll();assert.equal(changes,1);
  live.stop();
  assert.equal(liveLabel({state:'live',okAt:1000},4000),'Live · updated 3 s ago');
  assert.equal(liveLabel({state:'paused'}),'Paused');
});

test('Git view has no Refresh button and the header has a live indicator with a pause toggle',async()=>{
  assert.doesNotMatch(renderGitList({worktrees:[{id:'main',path:'/main',primary:true,available:true}]},'main','status',{available:true,entries:[]}),/Refresh|refresh-git/);
  const html=await readFile(new URL('../index.html',import.meta.url),'utf8');
  assert.match(html,/id="live-status"[^>]*aria-live="off"/);
  assert.match(html,/id="live-toggle"[^>]*aria-pressed="false"/);
});
