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
  return `<p class="breadcrumb"><a href="#changes">← All changes</a></p><div class="section-head"><div><h1>${esc(change.title || change.id)}</h1><p class="meta">${esc(change.id)}${change.source?.label || change.source?.ref ? ` · ${change.source.kind === 'ticket' ? `<a href="#ticket/${enc(change.source.ref)}">${esc(change.source.label || change.source.ref)}</a>` : esc(change.source.label || change.source.ref)}` : ''}</p></div>${status(change.stage || change.status)}${change.stage && change.status ? status(change.status) : ''}</div>
    ${change.outcome ? `<article class="card"><strong>Outcome</strong><p>${esc(change.outcome)}</p></article>`:''}
    ${change.blocker || change.decision ? `<article class="notice attention"><strong>${esc(change.decision?.question || change.blocker?.detail || 'Blocked')}</strong>${change.decision?.question && change.blocker?.detail && change.decision.question !== change.blocker.detail ? `<p>${esc(change.blocker.detail)}</p>` : ''}<p>Owner: ${esc(change.decision?.owner || change.blocker?.owner || 'Unassigned')}</p>${(change.blocker?.resolution || change.decision?.resolution) ? `<p>Clears when: ${esc(change.blocker?.resolution || change.decision?.resolution)}</p>`:''}</article>`:''}
    <div class="split"><section><h2>Prerequisites</h2>${edgeList(change.prerequisites,'prerequisites')}</section><section><h2>Dependents</h2>${edgeList(change.dependents,'dependents')}</section></div>
    <h2>Acceptance</h2>${acceptanceLinks.length ? `<p>${acceptanceLinks.join(' · ')}</p>` : ''}${asArray(change.acceptance).length ? asArray(change.acceptance).map(a=>`<article class="card"><div class="section-head"><h3>${esc(a.id)} · ${esc(a.criterion)}</h3>${status(a.status)}</div>${a.plan ? `<p><strong>Plan mapping:</strong> ${esc(a.plan.step || '')}</p><p><strong>Planned check:</strong> ${esc(a.plan.check || 'Not specified')}${a.plan.expected ? ` · Expected: ${esc(a.plan.expected)}`:''}</p>` : '<p class="subtle">No approved plan mapping.</p>'}<h4>Evidence</h4>${evidenceList(a.evidence)}</article>`).join('') : '<div class="empty">No acceptance rows recorded.</div>'}
    ${asArray(change.verification).length ? `<h2>Run verification</h2>${evidenceList(change.verification)}` : ''}
    <h2>Run history</h2>${asArray(change.attempts).length ? asArray(change.attempts).map(a=>`<details class="record" data-key="attempt:${esc(a.id)}"><summary>${esc(a.step || 'Attempt')} · ${status(a.status)} <code>${esc(a.id)}</code> <span class="subtle">${esc(a.timestamp || '')}</span></summary><p>${esc(a.summary || '')}</p></details>`).join('') : '<p class="subtle">No attempts recorded.</p>'}
    <p><strong>Last successful checkpoint:</strong> ${change.checkpoint ? `<code>${esc(change.checkpoint)}</code>` : 'None recorded'}</p>
    <h2>Documents</h2>${asArray(change.documents).length ? `<ul>${asArray(change.documents).map(d=>`<li>${docLink(d)} <span class="subtle">${esc(d.role)} · ${esc(d.revision || '')}</span></li>`).join('')}</ul>` : '<p class="subtle">No linked documents.</p>'}
    ${approved.length ? `<p>${approved.map(d=>docLink(d,`Open approved ${d.title || 'PRD'} and compare with current`)).join(' · ')}</p>` : '<p class="subtle">Approved copy unavailable; any linked requirement is a draft.</p>'}
    <nav class="toolbar" aria-label="Change actions">${change.worktreeId ? `<a href="#git/${enc(change.worktreeId)}/status">View file changes</a>` : ''}<a href="#backlog">Backlog</a></nav>${diagnostics(change.diagnostics)}`;
}

// ---- v2 views: Product, Releases, Backlog (read-only; the data is files or the tracker cache)
const percent = p => p?.percent == null ? 'No tickets' : `${p.done} of ${p.total} done · ${p.inProgress} in progress · ${p.inReview} in review`;
const bar = (p, name) => p?.total ? `<progress aria-label="${esc(name)}" value="${p.done}" max="${p.total}"></progress>` : '';
export function timeAgo(iso, now = Date.now()) {
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return 'at an unknown time';
  const s = Math.max(0, Math.round((now - then) / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}
export function trackerNote(tracker, now = Date.now()) {
  if (!tracker || tracker.source !== 'cache') return '';
  return tracker.missing
    ? `<p class="notice">${esc(tracker.say || 'No cache yet: ask the agent to refresh the backlog.')}</p>`
    : `<p class="subtle">${esc(tracker.kind)} tickets · cached ${esc(timeAgo(tracker.fetchedAt, now))}. The page never calls the tracker; ask the agent to refresh the backlog.</p>`;
}

// A small, safe Markdown renderer: everything is escaped first, only http(s) links are anchors, no raw HTML.
function inlineMd(source) {
  return String(source ?? '').split(/(`[^`]+`)/).map((part, i) => i % 2 ? `<code>${esc(part.slice(1, -1))}</code>`
    : esc(part).replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/(^|[^*\w])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" rel="noopener noreferrer">$1</a>').replace(/\[([^\]]+)\]\(([^)]*)\)/g, '$1')).join('');
}
export function renderMarkdown(source) {
  const lines = String(source ?? '').replace(/<!--[\s\S]*?-->/g, '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;
  const cells = line => line.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    if (/^```/.test(line)) {
      const code = [];
      for (i++; i < lines.length && !/^```/.test(lines[i]); i++) code.push(lines[i]);
      i++;
      out.push(`<pre class="pre">${esc(code.join('\n'))}</pre>`);
      continue;
    }
    const h = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (h) { const level = Math.min(6, h[1].length + 1); out.push(`<h${level}>${inlineMd(h[2])}</h${level}>`); i++; continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { out.push('<hr>'); i++; continue; }
    if (/^\s*\|/.test(line) && /^\s*\|?\s*:?-+/.test(lines[i + 1] ?? '')) {
      const head = cells(line);
      const rows = [];
      for (i += 2; i < lines.length && /^\s*\|/.test(lines[i]); i++) rows.push(cells(lines[i]));
      out.push(`<table class="md-table"><thead><tr>${head.map(c => `<th>${inlineMd(c)}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td>${inlineMd(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`);
      continue;
    }
    const list = line.match(/^(\s*)([-*]|\d+[.)])\s+/);
    if (list) {
      const tag = /\d/.test(list[2]) ? 'ol' : 'ul';
      const items = [];
      for (; i < lines.length; i++) {
        const m = lines[i].match(/^(\s*)([-*]|\d+[.)])\s+(.*)$/);
        if (m) items.push({ indent: m[1].length, text: m[3] });
        else if (/^\s+\S/.test(lines[i]) && items.length) items[items.length - 1].text += ` ${lines[i].trim()}`;
        else break;
      }
      out.push(`<${tag}>${items.map(item => `<li${item.indent >= 2 ? ' class="nested"' : ''}>${inlineMd(item.text)}</li>`).join('')}</${tag}>`);
      continue;
    }
    if (/^>/.test(line)) {
      const quote = [];
      for (; i < lines.length && /^>/.test(lines[i]); i++) quote.push(lines[i].replace(/^>\s?/, ''));
      out.push(`<blockquote>${inlineMd(quote.join(' '))}</blockquote>`);
      continue;
    }
    const para = [];
    for (; i < lines.length && lines[i].trim() && !/^(#{1,6}\s|```|\s*([-*]|\d+[.)])\s|>|\s*\|)/.test(lines[i]); i++) para.push(lines[i].trim());
    if (!para.length) { para.push(lines[i].trim()); i++; }
    out.push(`<p>${inlineMd(para.join(' '))}</p>`);
  }
  return out.join('\n');
}

const KIND_LABEL = { prd: 'Vision', release: 'Release', nfr: 'Non-functional requirements', stack: 'Tech stack', architecture: 'Architecture', adr: 'Decision record' };
const docState = d => d.changedSinceAccepted ? 'changed since accepted' : d.status || 'unknown';
const docStateClass = d => d.changedSinceAccepted ? 'stale' : d.status === 'accepted' ? 'passing' : '';
const docRow = d => `<article class="row"><strong class="row-title"><a href="#document/${enc(d.path)}">${esc(KIND_LABEL[d.kind] ?? d.kind)}${d.kind === 'release' || d.kind === 'adr' ? ` · ${esc(d.path.split('/').pop().replace(/\.md$/, ''))}` : ''}</a></strong><span class="mono">${esc(d.path)}</span><span class="subtle">${d.version == null ? '' : `v${esc(d.version)}`}</span><span class="status ${docStateClass(d)}">${esc(docState(d))}</span>${asArray(d.warnings).length ? `<details data-key="warn:${esc(d.path)}"><summary>${d.warnings.length} warning${d.warnings.length === 1 ? '' : 's'}</summary><ul>${d.warnings.map(w => `<li>${esc(w)}</li>`).join('')}</ul></details>` : ''}</article>`;

const questionRow = q => `<li>${status(q.status)} <strong>${esc(q.id)}</strong> ${esc(q.text)}${q.blocking ? ' <span class="status blocked">blocking</span>' : ''}${q.answer ? `<br><span class="subtle">Answer: ${esc(q.answer)}</span>` : q.recommendedAnswer ? `<br><span class="subtle">Recommended: ${esc(q.recommendedAnswer)}</span>` : ''}</li>`;
export function planningCard(p) {
  return `<article class="card"><div class="section-head"><h3>Planning ${esc(p.release)}</h3>${status(p.stage)}</div><p class="subtle">${esc(p.kind)} · ${esc(p.context)}${p.updatedAt ? ` · updated ${esc(p.updatedAt)}` : ''}</p>
    <ul>${asArray(p.documents).map(d => `<li>${esc(d.doc)}: <a href="#document/${enc(d.path)}">${esc(d.path)}</a> ${status(d.state)}</li>`).join('')}<li>Backlog draft: ${status(p.backlog?.state)}${p.backlog?.published ? ` · ${esc(p.backlog.published)} published` : ''}</li></ul>
    ${asArray(p.questions).length ? `<h4>Questions</h4><ul>${p.questions.map(questionRow).join('')}</ul>` : '<p class="subtle">No planning questions.</p>'}</article>`;
}
export function docChangeRows(changes) {
  const pending = asArray(changes).filter(c => c.status === 'proposed');
  return pending.length ? `<h2>Document changes waiting for a decision</h2>${pending.map(c => `<article class="card attention"><strong>${esc(c.id)} · ${esc(c.doc)} · ${esc(c.section)}</strong> ${status(c.status)}<p>${esc(c.reason)}</p><p class="subtle">${c.target ? `<a href="#document/${enc(c.target)}">${esc(c.target)}</a>` : ''}${c.changeId ? ` · raised in ${c.changeId ? `<a href="#change/${enc(c.changeId)}">${esc(c.changeId)}</a>` : ''}` : ''}</p></article>`).join('')}` : '';
}

export function renderProduct(data, planning) {
  const docs = asArray(data?.documents);
  const order = ['prd', 'release', 'nfr', 'stack', 'architecture', 'adr'];
  const sorted = [...docs].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
  return `<h1>Product</h1><p class="muted">The product and technical documents, with their acceptance state.</p>
    ${sorted.length ? sorted.map(docRow).join('') : '<div class="empty">No product documents yet. Planning a release creates them.</div>'}
    ${docChangeRows(planning?.docChanges)}
    ${asArray(planning?.planning).length ? `<h2>Planning in progress</h2>${planning.planning.map(planningCard).join('')}` : ''}
    ${diagnostics([...asArray(data?.diagnostics), ...asArray(planning?.diagnostics)])}`;
}

export function renderProductDocument(doc) {
  const history = asArray(doc.history);
  return `<p class="breadcrumb"><a href="#docs">← Product</a></p><div class="section-head"><div><h1>${esc(doc.title || doc.path)}</h1><p class="meta">${esc(doc.path)} · ${esc(KIND_LABEL[doc.kind] ?? doc.kind)}${doc.version == null ? '' : ` · v${esc(doc.version)}`}</p></div><span class="status ${docStateClass(doc)}">${esc(docState(doc))}</span></div>
    ${asArray(doc.warnings).length ? `<aside class="notice"><strong>Validation</strong><ul>${doc.warnings.map(w => `<li>${esc(w)}</li>`).join('')}</ul></aside>` : ''}
    ${doc.changedSinceAccepted ? '<p class="notice">This document was edited after it was accepted. It needs to be accepted again.</p>' : ''}
    <article class="card markdown">${renderMarkdown(doc.content)}</article>
    <h2>History</h2>${history.length ? `<table class="md-table"><thead><tr><th>Version</th><th>Date</th><th>Change</th><th>Raised by</th><th>Decisions</th></tr></thead><tbody>${history.map(h => `<tr><td>v${esc(h.version)}</td><td>${esc(h.date)}</td><td>${esc(h.change)}</td><td>${esc(h.byChange)}</td><td>${esc(asArray(h.adrs).join(', '))}</td></tr>`).join('')}</tbody></table>` : '<p class="subtle">No history recorded.</p>'}
    <p class="meta">Revision <code>${esc(doc.revision || '')}</code>${doc.acceptedRevision ? ` · accepted at <code>${esc(doc.acceptedRevision)}</code>` : ''}</p>`;
}

const readinessLabel = { ready: 'ready', 'no-record': 'not confirmed', 'not-ready': 'not ready', 'changed-since-ready': 'changed since ready', recorded: 'confirmed' };
const readinessClass = { ready: 'passing', 'changed-since-ready': 'stale', 'not-ready': 'blocked' };
const eligible = t => t.eligibility?.eligible ? '<span class="status passing" title="Can start a run now">Eligible now</span>' : '';
export function ticketRow(t, extra = '') {
  const searchable = `${t.ref} ${t.key} ${t.title} ${t.release ?? ''} ${t.epic ?? ''} ${t.status} ${t.readiness?.state ?? ''}`.toLowerCase();
  return `<article class="row change-item" data-search="${esc(searchable)}"><span class="mono">${esc(t.key)}</span><strong class="row-title"><a href="#ticket/${enc(t.ref)}">${esc(t.title)}</a></strong>${extra}${status(t.status)}<span class="status ${readinessClass[t.readiness?.state] ?? ''}">${esc(readinessLabel[t.readiness?.state] ?? label(t.readiness?.state ?? 'unknown'))}</span>${t.blocked ? `<span class="status blocked" title="Waiting for ${esc(asArray(t.blockedBy).join(', '))}">blocked</span>` : ''}${eligible(t)}${t.run ? `<a href="#change/${enc(t.run.changeId)}">Run ${esc(t.run.changeId)}</a>` : ''}</article>`;
}

export function renderReleases(data, planning) {
  const releases = asArray(data?.releases);
  return `<h1>Releases</h1><p class="muted">Each release with its epics and tickets.</p>${trackerNote(data?.tracker)}
    ${releases.length ? releases.map(r => `<article class="card"><div class="section-head"><h2><a href="#release/${enc(r.id)}">${esc(r.title)}</a></h2><span class="status ${docStateClass(r)}">${esc(r.path ? docState(r) : 'no document')}</span></div><p class="meta">${esc(r.id)}${r.kind ? ` · ${esc(r.kind)}` : ''} · ${asArray(r.epics).length} epic${asArray(r.epics).length === 1 ? '' : 's'}</p>${bar(r.progress, `${r.title} progress`)}<p class="stat">${esc(percent(r.progress))}</p>${r.planningStage ? `<p class="subtle">Planning stage: ${esc(r.planningStage)}</p>` : ''}</article>`).join('') : '<div class="empty">No releases yet. Planning a release creates the first one.</div>'}
    ${diagnostics([...asArray(data?.diagnostics), ...asArray(planning?.diagnostics)])}`;
}

export function renderRelease(data, planning) {
  const r = data?.release;
  if (!r) return `<h1>Release not found</h1><p>The requested release is unavailable.</p><a href="#releases">Back to releases</a>`;
  const plan = asArray(planning?.planning).find(p => p.release === r.id);
  const epic = e => `<section class="milestone" id="epic-${esc(e.id)}"><div class="section-head"><h2>${esc(e.id)} · ${esc(e.title)}</h2>${status(e.status)}</div>${e.outcome ? `<p>${esc(e.outcome)}</p>` : ''}<p class="subtle">Order ${esc(e.order ?? '?')}${asArray(e.dependsOn).length ? ` · depends on ${esc(e.dependsOn.join(', '))}` : ' · no dependencies'}</p>${asArray(e.capabilities).length ? `<ul>${e.capabilities.map(c => `<li>${esc(c)}</li>`).join('')}</ul>` : ''}${bar(e.progress, `${e.id} progress`)}<p class="stat">${esc(percent(e.progress))}</p>${asArray(e.tickets).length ? e.tickets.map(t => ticketRow(t)).join('') : '<p class="subtle">No tickets in this epic yet.</p>'}</section>`;
  return `<p class="breadcrumb"><a href="#releases">← Releases</a></p><div class="section-head"><div><h1>${esc(r.title)}</h1><p class="meta">${esc(r.id)}${r.kind ? ` · ${esc(r.kind)}` : ''}${r.version == null ? '' : ` · v${esc(r.version)}`}</p></div>${r.path ? `<span class="status ${docStateClass(r)}">${esc(docState(r))}</span>` : '<span class="status">no document</span>'}</div>
    ${trackerNote(data.tracker)}${r.goal ? `<article class="card"><strong>Goal</strong><p>${esc(r.goal)}</p></article>` : ''}
    <section class="card"><strong>Progress</strong>${bar(r.progress, 'Release progress')}<p class="stat">${esc(percent(r.progress))}</p></section>
    ${asArray(r.successCriteria).length ? `<h2>Success criteria</h2><ul>${r.successCriteria.map(c => `<li>${esc(c)}</li>`).join('')}</ul>` : ''}
    <h2>Epics</h2>${asArray(r.epics).length ? r.epics.map(epic).join('') : '<div class="empty">This release has no epics yet.</div>'}
    ${asArray(r.unassigned).length ? `<h2>Tickets without an epic</h2>${r.unassigned.map(t => ticketRow(t)).join('')}` : ''}
    ${r.path ? `<p><a href="#document/${enc(r.path)}">Open the release document</a></p>` : ''}
    ${plan ? `<h2>Planning</h2>${planningCard(plan)}` : ''}${diagnostics([...asArray(data.diagnostics), ...asArray(planning?.diagnostics)])}`;
}

export const BACKLOG_FILTERS = [
  ['all', 'All', () => true],
  ['ready', 'Ready', t => t.status === 'ready'],
  ['draft', 'Draft', t => t.status === 'draft'],
  ['changed', 'Changed since ready', t => t.readiness?.state === 'changed-since-ready'],
  ['blocked', 'Blocked', t => t.blocked === true],
  ['in-progress', 'In progress', t => t.status === 'in-progress'],
  ['in-review', 'In review', t => t.status === 'in-review'],
  ['eligible', 'Eligible now', t => t.eligibility?.eligible === true],
];
export function filterBacklog(tickets, filter) {
  const entry = BACKLOG_FILTERS.find(([id]) => id === filter) ?? BACKLOG_FILTERS[0];
  return asArray(tickets).filter(entry[2]);
}
export function renderBacklog(data, filter = 'all') {
  const tickets = asArray(data?.tickets), active = BACKLOG_FILTERS.some(([id]) => id === filter) ? filter : 'all';
  const shown = filterBacklog(tickets, active);
  const par = data?.parallel;
  return `<div class="section-head"><div><h1>Backlog</h1><p class="muted">Tickets with their readiness, dependencies and runs.${par ? ` ${esc(par.activeRuns)} of ${esc(par.maxActiveRuns)} parallel runs active.` : ''}</p></div><label>Filter <input class="search" id="change-filter" type="search" placeholder="Filter tickets…" aria-label="Filter tickets"></label></div>
    <nav class="tabs" aria-label="Backlog filters">${BACKLOG_FILTERS.map(([id, text, fn]) => `<a href="#backlog/${id}" ${id === active ? 'aria-current="page"' : ''}>${esc(text)} <span class="subtle">${tickets.filter(fn).length}</span></a>`).join('')}</nav>
    ${trackerNote(data?.tracker)}
    ${shown.length ? `<div id="change-list">${shown.map(t => ticketRow(t, `<span class="subtle">${esc([t.release, t.epic].filter(Boolean).join(' · '))}</span>`)).join('')}</div>` : `<div class="empty">${tickets.length ? 'No tickets match this filter.' : 'The backlog is empty.'}</div>`}
    ${diagnostics(data?.diagnostics)}`;
}

export function renderTicket(data, ref) {
  const t = asArray(data?.tickets).find(x => x.ref === ref);
  if (!t) return `<h1>Ticket not found</h1><p>The requested ticket is not in the backlog.</p><a href="#backlog">Back to the backlog</a>`;
  return `<p class="breadcrumb"><a href="#backlog">← Backlog</a></p><div class="section-head"><div><h1>${esc(t.title)}</h1><p class="meta">${esc(t.ref)}${t.release ? ` · <a href="#release/${enc(t.release)}">${esc(t.release)}</a>` : ''}${t.epic ? ` · ${esc(t.epic)}` : ''}</p></div>${status(t.status)}</div>
    <p><span class="status ${readinessClass[t.readiness?.state] ?? ''}">${esc(readinessLabel[t.readiness?.state] ?? label(t.readiness?.state ?? 'unknown'))}</span>${t.readiness?.approvedAt ? ` <span class="subtle">confirmed ${esc(t.readiness.approvedAt)}</span>` : ''} ${eligible(t)}</p>
    ${t.eligibility && !t.eligibility.eligible && asArray(t.eligibility.reasons).length ? `<p class="subtle">Not eligible now: ${t.eligibility.reasons.map(esc).join(' ')}</p>` : ''}
    <h2>Dependencies</h2>${asArray(t.dependencies).length ? `<ul>${t.dependencies.map(d => `<li><a href="#ticket/${enc(d.ref)}">${esc(d.ref)}</a> ${status(d.status)}</li>`).join('')}</ul>` : `<p class="subtle">${t.dependenciesKnown === false ? 'Dependencies are not part of the cached summary.' : 'No dependencies.'}</p>`}
    <h2>Runs</h2>${asArray(t.runs).length ? t.runs.map(r => `<article class="row"><a href="#change/${enc(r.changeId)}">${esc(r.changeId)}</a>${r.stage ? status(r.stage) : ''}${r.status ? status(r.status) : ''}</article>`).join('') : '<p class="subtle">No run has started on this ticket.</p>'}
    ${trackerNote(data.tracker)}${diagnostics(data.diagnostics)}`;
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
  if(!doc) return `<h1>Document not found</h1><p>This document is unavailable from the project catalog.</p><a href="#docs">Back to Product</a>`;
  const body=`<p class="breadcrumb"><a href="#docs">← Product</a></p><div class="section-head"><div><h1>${esc(doc.title || doc.path || doc.id)}</h1><p class="meta">${esc(doc.path || doc.id)} · ${esc(doc.role || 'document')} · ${esc(doc.revision || 'revision unknown')}</p></div>${status(doc.role)}</div>
    ${doc.truncated ? '<p class="notice">Content is truncated to the display limit.</p>':''}
    ${doc.mediaType?.startsWith('image/') && doc.content ? `<img alt="${esc(doc.title || 'Evidence image')}" src="data:${esc(['image/png','image/jpeg','image/gif','image/webp'].includes(doc.mediaType)?doc.mediaType:'image/png')};base64,${esc(doc.content)}">` : doc.content !== undefined ? `<pre class="pre">${esc(doc.content)}</pre>` : '<p class="notice">Content is unavailable.</p>'}
    ${doc.counterpartId ? `<p><a href="#document/${enc(doc.id)}/compare">${compare?'Showing comparison':'Compare with counterpart'}</a></p>`:''}
    ${compare ? counterpart ? `<section><h2>${esc(doc.role==='approved'?'Approved revision':'Selected revision')} compared with ${esc(counterpart.role || 'counterpart')} · ${esc(counterpart.title || counterpart.path || counterpart.id)}</h2>${lineDiff(doc.content,counterpart.content)}</section>` : doc.role==='draft' ? '<p class="notice">Approved copy unavailable. This document is a draft.</p>' : '<p class="notice">The counterpart revision is unavailable.</p>' : ''}`;
  return body;
}

export function renderGitList(data, selectedId, mode, result) {
  const trees=asArray(data?.worktrees), found=trees.find(t=>t.id===selectedId);
  const selector=`<label>Worktree <select id="worktree-select" aria-label="Select worktree">${trees.map(t=>`<option value="${esc(t.id)}" ${t.id===selectedId?'selected':''}>${esc(t.primary?'Primary checkout · ':'')}${esc(t.branch || (t.detached?'Detached HEAD':'Unknown branch'))} · ${esc(t.path)}${t.available?'':' · unavailable'}</option>`).join('')}</select></label>`;
  const modes=['status','staged','unstaged'];
  return `<h1>Git status</h1><div class="toolbar">${selector}<span class="tabs">${modes.map(m=>`<a href="#git/${enc(selectedId)}/${m}" ${m===mode?'aria-current="page"':''}>${m==='status'?'File status':m==='staged'?'Staged diff':'Unstaged diff'}</a>`).join('')}</span></div>
    ${!trees.length ? '<p class="empty">No worktrees are registered in this project.</p>' : !found ? '<p class="notice">This worktree is no longer registered. Its selection is preserved in the URL.</p>' : `<p class="subtle">${esc(found.path)} · ${esc(found.branch || (found.detached?'Detached HEAD':'Branch unavailable'))}${found.primary?' · Primary checkout':''}</p>`}
    ${result ? gitResultMarkup(result,mode) : '<div class="empty" role="status">Loading worktree…</div>'}${diagnostics(data?.diagnostics)}`;
}
function gitResultMarkup(result,mode) {
  if(!result.available) return `<p class="notice error">${esc(result.message || 'This worktree is unavailable. Its registration is preserved.')}</p>`;
  if(mode==='status') return asArray(result.entries).length ? `<div class="card"><p class="subtle">Index column shows staged state; worktree column shows unstaged state. ?? marks untracked files.</p>${result.entries.map(e=>`<article class="row"><code>${esc(e.index || ' ')}${esc(e.worktree || ' ')}</code><strong class="row-title">${esc(e.path || e.originalPath)}</strong>${e.originalPath ? `<span class="subtle">from ${esc(e.originalPath)}</span>`:''}</article>`).join('')}</div>` : '<div class="empty">Working tree is clean.</div>';
  return `${result.truncated?'<p class="notice">Diff output is truncated.</p>':''}${result.text ? `<pre class="pre">${esc(result.text)}</pre>` : `<div class="empty">No ${mode} changes.</div>`}`;
}


// ---- View state kept across automatic re-renders (pure; testable without a DOM) ----
const FILTER_ID = 'change-filter';
export function applyViewState(markup, state = {}) {
  const open = new Set(asArray(state.open).map(key => esc(key)));
  let out = String(markup ?? '');
  if (typeof state.filter === 'string' && state.filter) {
    out = out.replace(new RegExp(`(<input\\b[^>]*\\bid="${FILTER_ID}")`), `$1 value="${esc(state.filter)}"`);
  }
  if (open.size) {
    out = out.replace(/<details\b([^>]*?)\sdata-key="([^"]*)"([^>]*)>/g, (tag, before, key, after) =>
      open.has(key) && !/\sopen(?=[\s=>]|$)/.test(`${before}${after}`) ? tag.replace(/>$/, ' open>') : tag);
  }
  return out;
}
export function captureViewState(view, doc = document, win = window) {
  const active = doc.activeElement;
  let focus = null;
  if (active && view.contains(active)) {
    if (active.id) focus = { id: active.id, start: active.selectionStart ?? null, end: active.selectionEnd ?? null };
    else if (active.tagName === 'SUMMARY' && active.parentElement?.dataset?.key) focus = { summaryOf: active.parentElement.dataset.key };
  }
  return {
    filter: $(`#${FILTER_ID}`, view)?.value ?? '',
    open: [...view.querySelectorAll('details[data-key][open]')].map(node => node.dataset.key),
    scrollX: win.scrollX, scrollY: win.scrollY, focus,
  };
}
export function filterChanges(query, doc = document) {
  const q = String(query ?? '').toLowerCase();
  doc.querySelectorAll('.change-item').forEach(item => { item.hidden = !item.dataset.search.includes(q); });
}
function restoreViewState(view, state, win = window) {
  if (state.filter) filterChanges(state.filter);
  win.scrollTo(state.scrollX, state.scrollY);
  const f = state.focus;
  if (!f) return;
  let target = null;
  if (f.id) target = document.getElementById(f.id);
  else if (f.summaryOf) target = [...view.querySelectorAll('details[data-key]')].find(d => d.dataset.key === f.summaryOf)?.querySelector('summary');
  if (!target) return;
  target.focus({ preventScroll: true });
  if (f.start != null && target.setSelectionRange) { try { target.setSelectionRange(f.start, f.end); } catch { /* not a text input */ } }
}

// Should an automatic re-render wait? True while the user is typing or has a selection in the view.
export function shouldHold({ activeTag = '', lastInputAt = 0, composing = false, hasSelection = false, now = Date.now(), idleMs = 1500 }) {
  const editing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(String(activeTag).toUpperCase());
  return Boolean(composing || hasSelection || (editing && now - lastInputAt < idleMs));
}

// Polling hook. SSE can replace this function later with the same contract.
export function startLive({ intervalMs = 2000, fetchVersion, onChange, onStatus = () => {}, isHeld = () => false, isVisible = () => true, now = Date.now }) {
  let baseline = null, pending = false, paused = false, timer = null, stopped = false, busy = false;
  const schedule = () => { clearTimeout(timer); if (!paused && !stopped) timer = setTimeout(poll, intervalMs); };
  async function flush() {
    if (!pending || isHeld()) return;
    pending = false;
    try { await onChange(); } catch { /* the next poll reports problems */ }
  }
  async function poll() {
    if (paused || stopped || busy) return;
    if (!isVisible()) return schedule();
    busy = true;
    try {
      const version = await fetchVersion();
      if (baseline === null) baseline = version;
      else if (version !== baseline) { baseline = version; pending = true; }
      await flush();
      onStatus({ state: 'live', okAt: now(), pending });
    } catch (error) {
      onStatus({ state: 'error', error });
    } finally { busy = false; }
    schedule();
  }
  return {
    poll,
    pause() { paused = true; clearTimeout(timer); onStatus({ state: 'paused' }); },
    resume() { paused = false; poll(); },
    isPaused: () => paused,
    stop() { stopped = true; clearTimeout(timer); },
  };
}

export function liveLabel(status, now = Date.now()) {
  if (status.state === 'paused') return 'Paused';
  if (status.state === 'error') return 'Offline · retrying';
  if (status.okAt == null) return 'Live · connecting';
  const seconds = Math.max(0, Math.round((now - status.okAt) / 1000));
  return `Live · updated ${seconds} s ago${status.pending ? ' · refresh waiting' : ''}`;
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
    <p class="notice error">${esc(error.message || 'The request failed.')}</p>
    ${missing ? '' : '<button id="retry" type="button">Retry</button>'} <a href="#changes">Back to changes</a>`;
  $('#retry')?.addEventListener('click', () => renderRoute(routePath));
}

function setNav(page) {
  const section = ({ change: 'changes', document: 'docs', release: 'releases', ticket: 'backlog' })[page] ?? page;
  for (const link of document.querySelectorAll('.primary-nav a')) {
    if (link.hash === `#${section}`) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}

let renderSerial=0;let initialWorktreeId=null;
async function renderRoute(routePath = route(), moveFocus = false, live = false) {
  const serial=++renderSerial;if(!live){setBusy(true);setNav(routePath.page);}
  const saved=live?captureViewState($('#view')):null;
  if(!live)loading(({changes:'Changes',change:'Change',docs:'Product',document:'Document',releases:'Releases',release:'Release',backlog:'Backlog',ticket:'Ticket',git:'Git status'})[routePath.page]||'Harness UI');
  try {
    let markup='';
    switch(routePath.page){
      case 'changes': markup=renderChangeList(await getJSON('/api/changes'));break;
      case 'change': markup=renderChangeDetail(await getJSON(`/api/changes/${enc(routePath.id)}`));break;
      case 'docs': {
        const [documents,planning]=await Promise.all([getJSON('/api/documents'),getJSON('/api/planning')]);
        markup=renderProduct(documents,planning);break;
      }
      case 'releases': {
        const [releases,planning]=await Promise.all([getJSON('/api/releases'),getJSON('/api/planning')]);
        markup=renderReleases(releases,planning);break;
      }
      case 'release': {
        const [release,planning]=await Promise.all([getJSON(`/api/releases/${enc(routePath.id)}`),getJSON('/api/planning')]);
        markup=renderRelease(release,planning);break;
      }
      case 'backlog': markup=renderBacklog(await getJSON('/api/backlog'),routePath.id);break;
      case 'ticket': markup=renderTicket(await getJSON('/api/backlog'),routePath.id);break;
      case 'document': {
        const doc=await getJSON(`/api/documents/${enc(routePath.id)}`);
        if(doc.kind){markup=renderProductDocument(doc);break;}
        let counterpart=null;const compare=routePath.mode==='compare';
        if(compare&&doc.counterpartId){try{counterpart=await getJSON(`/api/documents/${enc(doc.counterpartId)}`)}catch(e){if(e.status!==404)throw e;}}
        markup=renderDocument(doc,counterpart,compare);break;
      }
      case 'git': {
        const trees=await getJSON('/api/worktrees');
        let selected=routePath.id;
        if(selected==='undefined'||!selected) selected=(initialWorktreeId&&trees.worktrees?.some(t=>t.id===initialWorktreeId)?initialWorktreeId:'') || trees.worktrees?.find(t=>t.primary)?.id || trees.worktrees?.[0]?.id || '';
        const mode=['status','staged','unstaged'].includes(routePath.mode)?routePath.mode:'status';
        let result=null;
        if(selected){try{result=await getJSON(`/api/worktrees/${enc(selected)}/${mode}`)}catch(e){if(e.status===404)result={available:false,message:'This worktree is unavailable.'};else throw e;}}
        markup=renderGitList(trees,selected,mode,result);
        break;
      }
      default: {
        const error = new Error('The requested view is unavailable.');
        error.status = 404;
        throw error;
      }
    }
    if(serial!==renderSerial)return;
    $('#view').innerHTML=saved?applyViewState(markup,saved):markup;
    $('#change-filter')?.addEventListener('input',e=>filterChanges(e.target.value));
    if(saved)restoreViewState($('#view'),saved);
    if(routePath.page==='git') {
      $('#worktree-select')?.addEventListener('change',e=>{location.hash=`#git/${enc(e.target.value)}/${routePath.mode||'status'}`});
    }
  } catch(error) { if(live)throw error; if(serial===renderSerial)fail(error,routePath); }
  finally {
    if (serial === renderSerial && !live) {
      setBusy(false);
      if (moveFocus && document.activeElement === document.body) $('#view').focus();
    }
  }
}
function bootLive() {
  const statusEl = $('#live-status'), toggle = $('#live-toggle');
  let lastInputAt = 0, composing = false, status = { state: 'live', okAt: null };
  const paint = () => { if (statusEl) statusEl.textContent = liveLabel(status); };
  const held = () => $('#view').getAttribute('aria-busy') === 'true' || shouldHold({
    activeTag: document.activeElement?.tagName, lastInputAt, composing, now: Date.now(),
    hasSelection: (() => { const sel = getSelection(); return Boolean(sel && !sel.isCollapsed && $('#view').contains(sel.anchorNode)); })(),
  });
  addEventListener('input', () => { lastInputAt = Date.now(); }, true);
  addEventListener('keydown', () => { lastInputAt = Date.now(); }, true);
  addEventListener('compositionstart', () => { composing = true; }, true);
  addEventListener('compositionend', () => { composing = false; lastInputAt = Date.now(); }, true);
  const live = startLive({
    intervalMs: 2000,
    isVisible: () => document.visibilityState === 'visible',
    isHeld: held,
    fetchVersion: async () => (await getJSON('/api/version')).version,
    onChange: async () => {
      const view = $('#view');
      view.setAttribute('aria-live', 'off');
      try { await renderRoute(route(), false, true); } finally { setTimeout(() => view.setAttribute('aria-live', 'polite'), 0); }
    },
    onStatus: next => { status = next.state === 'live' ? next : next.state === 'paused' || next.state === 'error' ? { ...status, ...next } : next; paint(); },
  });
  setInterval(paint, 1000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && !live.isPaused()) live.poll(); });
  toggle?.addEventListener('click', () => {
    if (live.isPaused()) { live.resume(); toggle.textContent = 'Pause'; toggle.setAttribute('aria-pressed', 'false'); }
    else { live.pause(); toggle.textContent = 'Resume'; toggle.setAttribute('aria-pressed', 'true'); }
    paint();
  });
  paint();
  live.poll();
}
if (typeof document !== 'undefined') {
  addEventListener('hashchange', () => renderRoute(route(), true));
  addEventListener('keydown',event=>{if(event.key==='/'&&!['INPUT','TEXTAREA','SELECT'].includes(document.activeElement?.tagName)){const search=$('#change-filter');if(search){event.preventDefault();search.focus()}}});
  getJSON('/api/project').catch(()=>null).then(project=>{
    const name=project?.name||project?.root||project?.path;if(name)$('#project-label').textContent=`${name} · read-only`;
    initialWorktreeId=typeof project?.initialWorktreeId==='string'&&project.initialWorktreeId?project.initialWorktreeId:null;
    if(!location.hash) location.hash=initialWorktreeId?`#git/${enc(initialWorktreeId)}/status`:'#changes';
    else renderRoute();
    bootLive();
  });
}
