const $ = (selector, root = document) => root.querySelector(selector);
const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
const enc = value => encodeURIComponent(String(value ?? ''));
const asArray = value => Array.isArray(value) ? value : [];
const label = value => String(value ?? '').replaceAll('-', ' ').replaceAll('_',' ');
const status = value => `<span class="status ${esc(String(value ?? '').toLowerCase())}">${esc(label(value || 'unknown'))}</span>`;
const docLink = (doc, text) => doc?.id ? `<a href="#document/${enc(doc.id)}">${esc(text || doc.title || doc.path || doc.id)}</a>` : '';

export function renderChangeList(data) {
  const changes = asArray(data?.changes);
  const attention = changes.filter(c => c.blocker || c.decision || ['blocked','waiting'].includes(String(c.status).toLowerCase()));
  const ownerGroups = new Map();
  for (const change of attention) {
    const recordedOwner=change.blocker?.owner || change.decision?.owner || 'Unassigned';
    const owner=String(recordedOwner).toLowerCase()==='ci'?'CI':recordedOwner;
    if(!ownerGroups.has(owner))ownerGroups.set(owner,[]);
    ownerGroups.get(owner).push(change);
  }
  const groupedOwners = [...ownerGroups.entries()];
  return `<div class="section-head"><div><h1>Changes</h1><p class="muted">Project changes, canonical run state, and blockers.</p></div><label>Filter <input class="search" id="change-filter" type="search" placeholder="Filter changes…" aria-label="Filter changes"></label></div>
    ${attention.length ? `<section aria-labelledby="attention-heading"><h2 id="attention-heading">Needs attention</h2>${groupedOwners.map(([owner,items])=>`<section><h3>${esc(owner)}</h3>${items.map(c => `<article class="card attention"><div class="row-title"><strong>${esc(c.title || c.id)}</strong> ${status(c.status)}</div><p>${esc(c.decision?.question || c.blocker?.detail || 'Waiting for an update.')}</p><p class="subtle">${c.blocker?.resolution || c.decision?.resolution ? `Clears when: ${esc(c.blocker?.resolution || c.decision?.resolution)}` : ''}</p><a href="#change/${enc(c.id)}">Open ${esc(c.id)}</a></article>`).join('')}</section>`).join('')}</section>` : ''}
    <h2>All changes <span class="subtle">(${changes.length})</span></h2>
    ${changes.length ? `<div id="change-list">${changes.map(c => `<article class="row change-item" data-search="${esc(`${c.id} ${c.title} ${c.source?.label ?? c.source?.ref ?? ''} ${c.stage} ${c.status} ${c.blocker?.owner ?? ''}`.toLowerCase())}"><span class="mono">${esc(c.id)}</span><strong class="row-title"><a href="#change/${enc(c.id)}">${esc(c.title || 'Untitled change')}</a></strong>${status(c.stage || c.status)}<span class="subtle">${esc(c.blocker?.owner ? `Owner: ${c.blocker.owner}` : c.source?.label || c.source?.ref || '')}</span><span class="subtle">${esc(c.updatedAt || '')}</span></article>`).join('')}</div>` : `<div class="empty">No changes found in this project.</div>`}
    ${diagnostics(data?.diagnostics)}`;
}

function diagnostics(items) { return asArray(items).length ? `<aside class="notice"><strong>Reader diagnostics</strong><ul>${asArray(items).map(x=>`<li>${esc(x)}</li>`).join('')}</ul></aside>` : ''; }
function evidenceList(items) { return asArray(items).length ? `<ul>${items.map(e=>`<li>${status(e.status)} ${esc(e.label || 'Evidence')}${e.detail ? ` — ${esc(e.detail)}`:''}${e.documentId ? ` · ${docLink({id:e.documentId},'Open evidence')}`:''}</li>`).join('')}</ul>` : '<p class="subtle">No evidence recorded.</p>'; }
function edgeList(items, relation) { return asArray(items).length ? asArray(items).map(e=>`<article class="edge"><strong>${e.changeId ? `<a href="#change/${enc(e.changeId)}">${esc(e.changeId)}</a>` : esc(e.label || 'Unresolved reference')}</strong><span>${status(e.status || e.kind)}</span><p>${esc(e.label || '')}${e.evidence ? ` · ${esc(e.evidence)}` : ''}</p>${e.changeId ? '' : '<small>Reference is unresolved and remains visible.</small>'}</article>`).join('') : `<p class="subtle">No ${relation} recorded.</p>`; }
export function renderChangeDetail(change) {
  if (!change) return `<h1>Change not found</h1><p>The requested change is unavailable.</p><a href="#changes">Back to changes</a>`;
  const documents = asArray(change.documents);
  const approved = documents.filter(doc => doc.role === 'approved');
  const requirements = approved.find(doc => doc.path?.endsWith('/requirements.md'));
  const plan = documents.find(doc => doc.path?.endsWith('/plan.md'));
  const acceptanceLinks = [requirements && docLink(requirements, 'Approved requirements'), plan && docLink(plan, 'Plan')].filter(Boolean);
  return `<p class="breadcrumb"><a href="#changes">← All changes</a></p><div class="section-head"><div><h1>${esc(change.title || change.id)}</h1><p class="meta">${esc(change.id)}${change.source?.label || change.source?.ref ? ` · ${esc(change.source.label || change.source.ref)}` : ''}</p></div>${status(change.stage || change.status)}${change.stage && change.status ? status(change.status) : ''}</div>
    ${change.outcome ? `<article class="card"><strong>Outcome</strong><p>${esc(change.outcome)}</p></article>`:''}
    ${change.blocker || change.decision ? `<article class="notice attention"><strong>${esc(change.decision?.question || change.blocker?.detail || 'Blocked')}</strong>${change.decision?.question && change.blocker?.detail && change.decision.question !== change.blocker.detail ? `<p>${esc(change.blocker.detail)}</p>` : ''}<p>Owner: ${esc(change.decision?.owner || change.blocker?.owner || 'Unassigned')}</p>${(change.blocker?.resolution || change.decision?.resolution) ? `<p>Clears when: ${esc(change.blocker?.resolution || change.decision?.resolution)}</p>`:''}</article>`:''}
    <div class="split"><section><h2>Prerequisites</h2>${edgeList(change.prerequisites,'prerequisites')}</section><section><h2>Dependents</h2>${edgeList(change.dependents,'dependents')}</section></div>
    <h2>Acceptance</h2>${acceptanceLinks.length ? `<p>${acceptanceLinks.join(' · ')}</p>` : ''}${asArray(change.acceptance).length ? asArray(change.acceptance).map(a=>`<article class="card"><div class="section-head"><h3>${esc(a.id)} · ${esc(a.criterion)}</h3>${status(a.status)}</div>${a.plan ? `<p><strong>Plan mapping:</strong> ${esc(a.plan.step || '')}</p><p><strong>Planned check:</strong> ${esc(a.plan.check || 'Not specified')}${a.plan.expected ? ` · Expected: ${esc(a.plan.expected)}`:''}</p>` : '<p class="subtle">No approved plan mapping.</p>'}<h4>Evidence</h4>${evidenceList(a.evidence)}</article>`).join('') : '<div class="empty">No acceptance rows recorded.</div>'}
    ${asArray(change.verification).length ? `<h2>Run verification</h2>${evidenceList(change.verification)}` : ''}
    <h2>Run history</h2>${asArray(change.attempts).length ? asArray(change.attempts).map(a=>`<details class="record"><summary>${esc(a.step || 'Attempt')} · ${status(a.status)} <code>${esc(a.id)}</code> <span class="subtle">${esc(a.timestamp || '')}</span></summary><p>${esc(a.summary || '')}</p></details>`).join('') : '<p class="subtle">No attempts recorded.</p>'}
    <p><strong>Last successful checkpoint:</strong> ${change.checkpoint ? `<code>${esc(change.checkpoint)}</code>` : 'None recorded'}</p>
    <h2>Documents</h2>${asArray(change.documents).length ? `<ul>${asArray(change.documents).map(d=>`<li>${docLink(d)} <span class="subtle">${esc(d.role)} · ${esc(d.revision || '')}</span></li>`).join('')}</ul>` : '<p class="subtle">No linked documents.</p>'}
    ${approved.length ? `<p>${approved.map(d=>docLink(d,`Open approved ${d.title || 'PRD'} and compare with current`)).join(' · ')}</p>` : '<p class="subtle">Approved copy unavailable; any linked requirement is a draft.</p>'}
    <nav class="toolbar" aria-label="Change actions">${change.worktreeId ? `<a href="#git/${enc(change.worktreeId)}/status">View file changes</a>` : ''}<a href="#roadmap">Roadmap</a></nav>${diagnostics(change.diagnostics)}`;
}

export function roadmapProgress(slices) {
  const all=asArray(slices), done=all.filter(s=>String(s.status).toLowerCase()==='done').length;
  const active=all.filter(s=>String(s.status).toLowerCase()==='in-progress').length;
  return {total:all.length,done,active,percent:all.length ? Math.round(done/all.length*100) : null};
}
function sliceCard(s) { return `<article class="row"><div class="row-title"><strong>${esc(s.title || s.id)}</strong>${s.outcome?`<p>${esc(s.outcome)}</p>`:''}</div>${status(s.status)}${asArray(s.changeIds).map(id=>`<a href="#change/${enc(id)}">${esc(id)}</a>`).join(' ')}${s.eligibility?.eligible ? '<span class="status passing">Ready to start</span>' : ''}${asArray(s.eligibility?.reasons).length ? `<details><summary>Eligibility reasons</summary><ul>${s.eligibility.reasons.map(x=>`<li>${esc(typeof x==='string'?x:JSON.stringify(x))}</li>`).join('')}</ul></details>`:''}${asArray(s.eligibility?.evidence).length ? `<p class="subtle">Evidence: ${s.eligibility.evidence.map(x=>esc(typeof x==='string'?x:JSON.stringify(x))).join(' · ')}</p>`:''}</article>`; }
export function renderRoadmap(data, readyOnly=false) {
  const milestones=asArray(data?.milestones), slices=milestones.flatMap(m=>asArray(m.slices)), progress=roadmapProgress(slices);
  return `<div class="section-head"><div><h1>Product roadmap</h1><p class="muted">Progress is calculated across every slice, including filtered views.</p></div><nav class="tabs"><a href="#roadmap" ${!readyOnly?'aria-current="page"':''}>All slices</a><a href="#roadmap/ready" ${readyOnly?'aria-current="page"':''}>Ready to start</a></nav></div>
    <section class="card"><strong>Overall progress</strong>${progress.total ? `<progress aria-label="Completed slices" value="${progress.done}" max="${progress.total}"></progress><p class="stat">${progress.done} of ${progress.total} complete · ${progress.active} in progress</p>` : '<p class="stat">No roadmap progress to report.</p>'}</section>
    ${milestones.map(m=>{const ms=asArray(m.slices), mp=roadmapProgress(ms), visible=readyOnly?ms.filter(s=>s.eligibility?.eligible):ms;if(!visible.length)return '';return `<section class="milestone"><h2>${esc(m.title)}</h2>${m.outcome?`<p>${esc(m.outcome)}</p>`:''}<p class="stat">${mp.total ? `${mp.done} of ${mp.total} complete · ${mp.active} in progress` : 'No slices'}</p>${mp.total?`<progress aria-label="${esc(m.title)} completed slices" value="${mp.done}" max="${mp.total}"></progress>`:''}${visible.map(sliceCard).join('')}</section>`}).join('') || `<div class="empty">${readyOnly?'No slices are ready to start.':'No roadmap is available for this project.'}</div>`}${diagnostics(data?.diagnostics)}`;
}

export function renderDocuments(data) {
  const docs=asArray(data?.documents);
  return `<h1>Documentation</h1><p class="muted">Project documents and run evidence available through the workspace catalog.</p>${docs.length ? docs.map(d=>`<article class="row"><strong class="row-title">${docLink(d)}</strong><span class="mono">${esc(d.path || d.id)}</span>${status(d.role)}<span class="subtle">${esc(d.revision || '')}</span>${d.counterpartId ? ` · <a href="#document/${enc(d.id)}/compare">Compare revisions</a>`:''}</article>`).join('') : '<div class="empty">No supported documents found in this project.</div>'}${diagnostics(data?.diagnostics)}`;
}
function lineDiff(left, right) {
  const before = String(left ?? '').split('\n');
  const after = String(right ?? '').split('\n');
  let first = 0;
  while (first < before.length && first < after.length && before[first] === after[first]) first++;
  if (first === before.length && first === after.length) {
    return '<p class="notice success">The two revisions are identical.</p>';
  }
  let endBefore = before.length;
  let endAfter = after.length;
  while (endBefore > first && endAfter > first && before[endBefore - 1] === after[endAfter - 1]) {
    endBefore--;
    endAfter--;
  }
  const lines = [];
  if (endBefore - first === endAfter - first) {
    for (let i = first; i < endBefore; i++) {
      if (before[i] === after[i]) continue;
      lines.push(`<div class="diff-old">− ${esc(before[i])}</div>`);
      lines.push(`<div class="diff-new">+ ${esc(after[i])}</div>`);
    }
  } else {
    for (const line of before.slice(first, endBefore)) lines.push(`<div class="diff-old">− ${esc(line)}</div>`);
    for (const line of after.slice(first, endAfter)) lines.push(`<div class="diff-new">+ ${esc(line)}</div>`);
  }
  return `<div class="pre" aria-label="Changed lines">${lines.join('')}</div>`;
}
export function renderDocument(doc, counterpart=null, compare=false) {
  if(!doc) return `<h1>Document not found</h1><p>This document is unavailable from the project catalog.</p><a href="#docs">Back to Documentation</a>`;
  const body=`<p class="breadcrumb"><a href="#docs">← Documentation</a></p><div class="section-head"><div><h1>${esc(doc.title || doc.path || doc.id)}</h1><p class="meta">${esc(doc.path || doc.id)} · ${esc(doc.role || 'document')} · ${esc(doc.revision || 'revision unknown')}</p></div>${status(doc.role)}</div>
    ${doc.truncated ? '<p class="notice">Content is truncated to the workspace display limit.</p>':''}
    ${doc.mediaType?.startsWith('image/') && doc.content ? `<img alt="${esc(doc.title || 'Evidence image')}" src="data:${esc(['image/png','image/jpeg','image/gif','image/webp'].includes(doc.mediaType)?doc.mediaType:'image/png')};base64,${esc(doc.content)}">` : doc.content !== undefined ? `<pre class="pre">${esc(doc.content)}</pre>` : '<p class="notice">Content is unavailable.</p>'}
    ${doc.counterpartId ? `<p><a href="#document/${enc(doc.id)}/compare">${compare?'Showing comparison':'Compare with counterpart'}</a></p>`:''}
    ${compare ? counterpart ? `<section><h2>${esc(doc.role==='approved'?'Approved revision':'Selected revision')} compared with ${esc(counterpart.role || 'counterpart')} · ${esc(counterpart.title || counterpart.path || counterpart.id)}</h2>${lineDiff(doc.content,counterpart.content)}</section>` : doc.role==='draft' ? '<p class="notice">Approved copy unavailable. This document is a draft.</p>' : '<p class="notice">The counterpart revision is unavailable.</p>' : ''}`;
  return body;
}

export function renderGitList(data, selectedId, mode, result) {
  const trees=asArray(data?.worktrees), found=trees.find(t=>t.id===selectedId);
  const selector=`<label>Worktree <select id="worktree-select" aria-label="Select worktree">${trees.map(t=>`<option value="${esc(t.id)}" ${t.id===selectedId?'selected':''}>${esc(t.primary?'Primary checkout · ':'')}${esc(t.branch || (t.detached?'Detached HEAD':'Unknown branch'))} · ${esc(t.path)}${t.available?'':' · unavailable'}</option>`).join('')}</select></label>`;
  const modes=['status','staged','unstaged'];
  return `<h1>Git status</h1><div class="toolbar">${selector}<span class="tabs">${modes.map(m=>`<a href="#git/${enc(selectedId)}/${m}" ${m===mode?'aria-current="page"':''}>${m==='status'?'File status':m==='staged'?'Staged diff':'Unstaged diff'}</a>`).join('')}</span><button id="refresh-git" type="button">Refresh</button></div>
    ${!trees.length ? '<p class="empty">No worktrees are registered in this project.</p>' : !found ? '<p class="notice">This worktree is no longer registered. Its selection is preserved in the URL.</p>' : `<p class="subtle">${esc(found.path)} · ${esc(found.branch || (found.detached?'Detached HEAD':'Branch unavailable'))}${found.primary?' · Primary checkout':''}</p>`}
    ${result ? gitResultMarkup(result,mode) : '<div class="empty" role="status">Loading worktree…</div>'}${diagnostics(data?.diagnostics)}`;
}
function gitResultMarkup(result,mode) {
  if(!result.available) return `<p class="notice error">${esc(result.message || 'This worktree is unavailable. Its registration is preserved.')}</p>`;
  if(mode==='status') return asArray(result.entries).length ? `<div class="card"><p class="subtle">Index column shows staged state; worktree column shows unstaged state. ?? marks untracked files.</p>${result.entries.map(e=>`<article class="row"><code>${esc(e.index || ' ')}${esc(e.worktree || ' ')}</code><strong class="row-title">${esc(e.path || e.originalPath)}</strong>${e.originalPath ? `<span class="subtle">from ${esc(e.originalPath)}</span>`:''}</article>`).join('')}</div>` : '<div class="empty">Working tree is clean.</div>';
  return `${result.truncated?'<p class="notice">Diff output is truncated.</p>':''}${result.text ? `<pre class="pre">${esc(result.text)}</pre>` : `<div class="empty">No ${mode} changes.</div>`}`;
}

async function getJSON(path) {
  const response = await fetch(path, { headers: { Accept: 'application/json' } });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    const error = new Error(body?.error || `Request failed (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return response.json();
}
function route() {
  const raw = location.hash.slice(1) || 'changes';
  try {
    const [page, id, mode] = raw.split('/').map(decodeURIComponent);
    return { page, id, mode };
  } catch {
    return { page: 'invalid' };
  }
}

function setBusy(busy) {
  $('#view').setAttribute('aria-busy', String(busy));
}

function loading(title) {
  $('#view').innerHTML = `<h1>${esc(title)}</h1><p class="empty" role="status">Loading…</p>`;
}

function fail(error, routePath) {
  const missing = error.status === 404;
  $('#view').innerHTML = `<h1>${missing ? 'Not found' : 'Unable to load this view'}</h1>
    <p class="notice error">${esc(error.message || 'The workspace request failed.')}</p>
    ${missing ? '' : '<button id="retry" type="button">Retry</button>'} <a href="#changes">Back to changes</a>`;
  $('#retry')?.addEventListener('click', () => renderRoute(routePath));
}

function setNav(page) {
  const section = ({ change: 'changes', document: 'docs' })[page] ?? page;
  for (const link of document.querySelectorAll('.primary-nav a')) {
    if (link.hash === `#${section}`) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}

let renderSerial=0;
async function renderRoute(routePath = route(), moveFocus = false) {
  const serial=++renderSerial;setBusy(true);setNav(routePath.page);loading(({changes:'Changes',change:'Change',roadmap:'Roadmap',docs:'Documentation',document:'Document',git:'Git status'})[routePath.page]||'Workspace');
  try {
    let markup='';
    switch(routePath.page){
      case 'changes': markup=renderChangeList(await getJSON('/api/changes'));break;
      case 'change': markup=renderChangeDetail(await getJSON(`/api/changes/${enc(routePath.id)}`));break;
      case 'roadmap': markup=renderRoadmap(await getJSON('/api/roadmap'),routePath.id==='ready');break;
      case 'docs': markup=renderDocuments(await getJSON('/api/documents'));break;
      case 'document': {
        const doc=await getJSON(`/api/documents/${enc(routePath.id)}`);
        let counterpart=null;const compare=routePath.mode==='compare';
        if(compare&&doc.counterpartId){try{counterpart=await getJSON(`/api/documents/${enc(doc.counterpartId)}`)}catch(e){if(e.status!==404)throw e;}}
        markup=renderDocument(doc,counterpart,compare);break;
      }
      case 'git': {
        const trees=await getJSON('/api/worktrees');
        let selected=routePath.id;
        if(selected==='undefined'||!selected) selected=trees.worktrees?.find(t=>t.primary)?.id || trees.worktrees?.[0]?.id || '';
        const mode=['status','staged','unstaged'].includes(routePath.mode)?routePath.mode:'status';
        let result=null;
        if(selected){try{result=await getJSON(`/api/worktrees/${enc(selected)}/${mode}`)}catch(e){if(e.status===404)result={available:false,message:'This worktree is unavailable.'};else throw e;}}
        markup=renderGitList(trees,selected,mode,result);
        break;
      }
      default: {
        const error = new Error('The requested workspace view is unavailable.');
        error.status = 404;
        throw error;
      }
    }
    if(serial!==renderSerial)return;
    $('#view').innerHTML=markup;
    $('#change-filter')?.addEventListener('input',e=>{const query=e.target.value.toLowerCase();document.querySelectorAll('.change-item').forEach(item=>{item.hidden=!item.dataset.search.includes(query)})});
    if(routePath.page==='git') {
      $('#worktree-select')?.addEventListener('change',e=>{location.hash=`#git/${enc(e.target.value)}/${routePath.mode||'status'}`});
      $('#refresh-git')?.addEventListener('click',()=>renderRoute(routePath));
    }
  } catch(error) { if(serial===renderSerial)fail(error,routePath); }
  finally {
    if (serial === renderSerial) {
      setBusy(false);
      if (moveFocus && document.activeElement === document.body) $('#view').focus();
    }
  }
}
if (typeof document !== 'undefined') {
  addEventListener('hashchange', () => renderRoute(route(), true));
  addEventListener('keydown',event=>{if(event.key==='/'&&!['INPUT','TEXTAREA','SELECT'].includes(document.activeElement?.tagName)){const search=$('#change-filter');if(search){event.preventDefault();search.focus()}}});
  getJSON('/api/project').then(project=>{const name=project.name||project.root||project.path;if(name)$('#project-label').textContent=`${name} · read-only`}).catch(()=>{});
  if(!location.hash) location.hash='#changes';
  else renderRoute();
}
