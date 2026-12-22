'use strict';
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const escapeHTML = (value) => String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
const number = (n) => Number(n || 0).toLocaleString('zh-CN');
const UI_STATE_KEY = 'logscope.ui.v1';
const COLLECT_JOB_KEY = 'logscope.collector.job';
let savedUI={};
try { savedUI=JSON.parse(localStorage.getItem(UI_STATE_KEY)||'{}'); } catch {}
if(savedUI.view==='terminal')savedUI.view='chat';
const state = { dataset: savedUI.dataset || '', datasets: [], files: [], view: 'search', page: 1, tracePage: 1, lastSearch: null, lastTrace: null, rows: new Map(), searchSerial: 0, traceSerial: 0, refreshSerial: 0, correlation: null, collectionSerial: 0, uiRestored: false, datasetsLoading: false, datasetRefreshPending: true };
let datasetRetryTimer;
let collectorEnvironments=[];
let lastCollectionJob;
let toastTimer;
function toast(message) { $('#toast').textContent = message; $('#toast').hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => $('#toast').hidden = true, 4500); }
function progressHTML(title, detail='', percent=null, tone='active') {
  const determinate=Number.isFinite(percent),value=determinate?Math.max(0,Math.min(100,Math.round(percent))):null;
  return `<div class="progress-copy"><strong>${escapeHTML(title)}</strong>${detail?`<span>${escapeHTML(detail)}</span>`:''}</div><div class="progress-track ${determinate?'determinate':'indeterminate'} ${escapeHTML(tone)}"${determinate?` role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${value}"`:' role="progressbar" aria-label="正在处理"'}><span style="${determinate?`width:${value}%`:''}"></span></div>${determinate?`<div class="progress-percent">${value}%</div>`:''}`;
}
function showProgress(element,title,detail='',percent=null,tone='active') {
  element.innerHTML=progressHTML(title,detail,percent,tone);
}
async function api(path, body) {
  const response = await fetch(path, body === undefined ? {} : { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(body) });
  const result = await response.json();
  if (!response.ok) {
    const error = new Error(result.error || '请求失败');
    error.status = response.status; error.code = result.code || '';
    if (error.code === 'INDEX_MAINTENANCE') document.dispatchEvent(new CustomEvent('logscope:maintenance', {detail:error}));
    throw error;
  }
  return result;
}
function paramsURL(params) { return new URLSearchParams(Object.entries(params).filter(([,v]) => v !== '' && v != null)).toString(); }
function needDataset() { if (state.retentionBusy) { toast('正在清理过期索引并释放磁盘空间，请完成后再搜索'); return false; } if (!state.dataset) { toast('请先导入并选择一个日志包'); return false; } return true; }
function formState(form) {
  const result={};
  for(const element of form.elements) if(element.name||element.id) {
    const key=element.name||element.id;
    if(element.type==='checkbox')result[key]=element.checked;
    else if(!['submit','button','file'].includes(element.type))result[key]=element.value;
  }
  return result;
}
function saveUI() {
  if (!state.uiRestored) return;
  const value={dataset:state.dataset,view:state.view,search:formState($('#searchForm')),
    advanced:$('#advanced').open,trace:$('#traceId').value,fileSearch:$('#fileSearch').value,
    collector:{environment:$('#collectEnvironment').value,pod:$('#collectPod').value,start:$('#collectStart').value,end:$('#collectEnd').value,
      url:$('#collectUrl').value,user:$('#collectUser').value,headless:$('#collectHeadless').value,
      timeout:$('#collectTimeout').value,poll:$('#collectPoll').value,encoding:$('#collectEncoding').value,
      offset:$('#collectOffset').value,unit:$('#collectUnit').value}};
  try { localStorage.setItem(UI_STATE_KEY,JSON.stringify(value)); } catch {}
}
function restoreSearchForm(values={}) {
  const dynamic=new Set(['node','pod','service','kind','logical_filename']);
  for(const element of $('#searchForm').elements) {
    const key=element.name||element.id;
    if(!key||dynamic.has(key)||values[key]===undefined)continue;
    if(element.type==='checkbox')element.checked=Boolean(values[key]); else element.value=values[key];
  }
  if(values.node){$('#node').value=values.node;updateFilters();}
  if(values.pod){$('#pod').value=values.pod;updateFilters();}
  if(values.service){$('#service').value=values.service;updateFilters();}
  if(values.kind){$('#kind').value=values.kind;updateFilters();}
  if(values.logical_filename)$('#logicalFilename').value=values.logical_filename;
  $('#advanced').open=Boolean(savedUI.advanced);updateFilters();
}
function highlight(raw, keyword) {
  if (!keyword) return escapeHTML(raw);
  const sensitive = state.lastSearch?.case === '1';
  const text = sensitive ? raw : raw.toLowerCase();
  const query = sensitive ? keyword : keyword.toLowerCase();
  let out = '', offset = 0, match;
  while ((match = text.indexOf(query, offset)) >= 0) {
    out += escapeHTML(raw.slice(offset, match)) + '<mark>' + escapeHTML(raw.slice(match, match + keyword.length)) + '</mark>';
    offset = match + keyword.length;
  }
  return out + escapeHTML(raw.slice(offset));
}
const viewMeta = {
  search:['全局搜索','每一条日志，都有迹可循。','跨节点搜索，从接口请求一路定位到异常现场。'],
  trace:['流水号追踪','把一次请求，完整串起来。','跨 Pod 汇集同一流水号，按时间还原请求过程。'],
  files:['日志文件','每个节点，每份日志。','查看解析到的原始文件及其完整压缩包来源。'],
  chat:['AI 排查','说出问题，让证据回答。','直接对话，查询日志与项目代码；过程可见，结果可追溯。']
};
function setView(view) {
  if(view==='terminal')view='chat';
  if(!viewMeta[view])view='search';
  state.view = view;
  $$('.nav').forEach(b => b.classList.toggle('active', b.dataset.view === view));
  Object.keys(viewMeta).forEach(v => $('#' + v + 'View').hidden = v !== view);
  const [label,title,description] = viewMeta[view];
  $('#viewLabel').textContent=label; $('#viewTitle').textContent=title; $('#viewDescription').textContent=description;
  if (view === 'files') renderFiles();
  document.dispatchEvent(new CustomEvent('logscope:view', {detail: view}));
  saveUI();
}
function empty(container, title, message, importButton=false) {
  container.innerHTML = `<div class="empty"><span class="empty-icon">⌕</span><h2>${escapeHTML(title)}</h2><p>${escapeHTML(message)}</p>${importButton ? '<button class="primary" data-action="upload">＋ 导入第一个日志包</button>' : ''}</div>`;
}
function clearResults() {
  state.lastSearch = null; state.lastTrace = null; state.rows.clear(); state.searchSerial++; state.traceSerial++;
  $('#searchActivity').hidden=true;$('#traceActivity').hidden=true;
  $('#searchForm button[type="submit"]').disabled=false;$('#searchForm button[type="submit"]').innerHTML='搜索日志 <span>↵</span>';$('#traceForm button').disabled=false;
  state.correlation = null; $('#correlation').hidden = true;
  empty($('#searchResults'), state.dataset ? '准备好，从一个关键词开始' : '无需解压，从目录确认开始', state.dataset ? '输入接口、异常关键字或时间片段，搜索全部节点；也可以直接搜索查看所有日志。' : '上传 ZIP，扫描实际目录并确认范围后，统一搜索各节点的文本与 GZIP 日志。', !state.dataset);
  empty($('#traceResults'),'输入流水号，查看请求时间线','流水号按原始字符串匹配，长数字不会丢失精度。');
}
async function refreshDatasets(selectId) {
  const serial = ++state.refreshSerial;
  clearTimeout(datasetRetryTimer);
  state.datasetsLoading = true;
  try {
  const datasets = await api('/api/datasets');
  if (serial !== state.refreshSerial) return;
  const ready = datasets.filter(d => d.state === 'ready');
  state.datasets=datasets;
  const previous = state.dataset;
  if (selectId && ready.some(d => d.id === selectId)) state.dataset = selectId;
  else if (!ready.some(d => d.id === state.dataset)) state.dataset = ready[0]?.id || '';
  $('#dataset').innerHTML = ready.length ? ready.map(d => `<option value="${d.id}">${escapeHTML(d.name)}</option>`).join('') : '<option value="">尚未导入日志包</option>';
  $('#dataset').value = state.dataset;
  const current = ready.find(d => d.id === state.dataset);
  $('#datasetInfo').textContent = current ? `${number(current.files)} 份日志文件 · ${current.storage_mode==='direct'?'免建索引 · 按需搜索':number(current.records)+' 条记录'} · 原包 ${formatBytes(current.archive_bytes)}${current.audit?.manifest_checked ? ' · 清单缺失 '+number(current.audit.missing_count)+' 份' : ''}` : '上传 ZIP，确认目录后直接搜索，也可建立索引。';
  $('#deleteDataset').disabled=!current;
  const pending = datasets.find(d => d.state === 'importing');
  const scanning = datasets.find(d => d.state === 'scanning');
  const deleting = datasets.find(d => d.state === 'deleting');
  const failed = datasets.find(d => d.state === 'failed');
  const status = $('#importStatus');
  status.classList.remove('failed','complete');
  if (deleting) {
    status.hidden=false;showProgress(status,`正在删除 ${deleting.name}`,'正在释放磁盘空间，请稍候…');
  } else if (pending) {
    status.hidden = false;
    const p=pending.progress||{};
    const current=p.current?` · ${p.current}`:'';
    if(pending.storage_mode==='direct'||p.stage==='preparing_direct')showProgress(status,`正在准备直接搜索：${pending.name}`,`已准备 ${number(p.files)} 个文件 · ${formatBytes(p.bytes)}${current} · 不建立全文索引`);
    else showProgress(status,`正在解析并建立索引：${pending.name}`,`已处理 ${number(p.files)} 个文件 · ${number(p.records)} 条记录 · ${formatBytes(p.bytes)} · ${number(p.records_per_second)} 条/秒${current}`);
  } else if (scanning) {
    status.hidden = false; showProgress(status, `正在扫描 ZIP 目录：${scanning.name}`, '只识别目录与日志样例，确认后可直接搜索，也可选择建立索引。');
  } else if (failed && !failed.layout_available && datasets[0]?.id === failed.id && !selectId) {
    status.hidden = false; status.classList.add('failed'); status.textContent = `导入失败：${failed.name} — ${failed.error}。已有日志包仍可使用。`;
  } else if (current?.warnings?.length) {
    status.hidden = false; status.textContent = '导入提示：' + current.warnings.join('；');
  } else status.hidden = true;
  if (previous !== state.dataset || (state.dataset && !state.files.length)) {
    state.files = []; clearResults(); renderFiles();
    if (previous !== state.dataset && $('#contextDialog').open) $('#contextDialog').close();
    const files = state.dataset ? await api('/api/files?dataset=' + state.dataset) : [];
    if (serial !== state.refreshSerial) return;
    state.files = files;
    updateFilters(); clearResults(); renderFiles();
  }
  state.datasetRefreshPending = false;
  $('#datasetLoadNotice').hidden = true;
  saveUI();
  document.dispatchEvent(new CustomEvent('logscope:datasets', {detail: datasets}));
  return datasets;
  } catch (error) {
    if (serial !== state.refreshSerial) return;
    state.datasetRefreshPending = true;
    $('#datasetLoadNotice').hidden = false;
    $('#datasetLoadMessage').textContent = error.code === 'INDEX_MAINTENANCE'
      ? '日志索引正在维护，列表稍后自动重试。已保留你的页面和输入内容。'
      : `日志包列表暂未加载：${error.message}。已保留输入内容，可以重试。`;
    datasetRetryTimer = setTimeout(() => { void refreshDatasets().catch(() => {}); }, error.code === 'INDEX_MAINTENANCE' ? 10000 : 5000);
    throw error;
  } finally { if (serial === state.refreshSerial) state.datasetsLoading = false; }
}
function formatBytes(value) {
  let size=Number(value||0),unit='B';
  for(const next of ['KB','MB','GB','TB']){if(size<1024)break;size/=1024;unit=next;}
  return `${size>=10||unit==='B'?size.toFixed(0):size.toFixed(1)} ${unit}`;
}
function options(id, values, label) {
  const element = $('#' + id), old = element.value;
  element.innerHTML = `<option value="">${label}</option>` + [...new Set(values)].sort().map(v => `<option value="${escapeHTML(v)}">${escapeHTML(v)}</option>`).join('');
  if (values.includes(old)) element.value=old;
}
function updateFilters() {
  options('node',state.files.map(f => f.node),'全部节点');
  const candidates = state.files.filter(f => !$('#node').value || f.node === $('#node').value);
  // Encode namespace separately so identical pod names in different namespaces stay distinct.
  options('pod',candidates.map(f => f.namespace + '/' + f.pod),'全部 Pod');
  options('service',candidates.filter(f => !$('#pod').value || f.namespace + '/' + f.pod === $('#pod').value).map(f => f.service),'全部服务');
  const scoped=candidates.filter(f => !$('#pod').value || f.namespace + '/' + f.pod === $('#pod').value).filter(f => !$('#service').value || f.service === $('#service').value);
  options('kind',scoped.map(f => f.kind),'全部类型');
  options('logicalFilename',scoped.filter(f => !$('#kind').value || f.kind === $('#kind').value).map(f => f.logical_filename || f.filename),'全部日志文件');
  $('#scopeText').textContent = `当前范围：${$('#node').value || '全部节点'} · ${$('#pod').value || '全部 Pod'} · ${$('#logicalFilename').value || $('#kind').value || '全部日志'}`;
}
function searchParams() {
  const params = Object.fromEntries(new FormData($('#searchForm')));
  if (params.pod) { const slash=params.pod.indexOf('/'); params.namespace=params.pod.slice(0,slash); params.pod=params.pod.slice(slash+1); }
  for (const key of ['start','end']) if (params[key]) params[key]=normalizeTimeFilter(params[key]);
  saveUI();return {...params,dataset:state.dataset};
}
function normalizeTimeFilter(value) {
  let text=value.trim().replace(/^\[|\]$/g,'').replaceAll('/','-').replace('T',' ');
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(text)) text+=':00';
  text=text.replace(/([+-]\d{2}):(\d{2})$/,'$1$2');
  if (!/[+-]\d{4}$/.test(text)) text+=' '+$('#filterOffset').value;
  return text;
}
function rowHTML(row, keyword, timeline=false) {
  state.rows.set(String(row.id),row);
  const error = row.status >= 400 || ['ERROR','FATAL'].includes(row.level);
  return `<article class="log-row"><div class="log-meta"><span class="log-time">${escapeHTML(row.time || '未识别时间')}</span><span class="badge ${error ? 'error' : row.level === 'WARN' ? 'warn' : ''}">${escapeHTML(row.level || 'RAW')}</span>${row.status ? `<span class="badge ${row.status>=400?'error':'success'}">${row.status}</span>`:''}<span class="log-pod">${escapeHTML(row.pod)}</span><span class="log-kind">${escapeHTML(row.filename)}</span>${row.duration!=null?`<span>${number(row.duration)} ms</span>`:''}<span class="log-number">L${row.line}${row.end_line>row.line?'–'+row.end_line:''}</span></div><pre class="log-content ${error?'is-error':''}">${highlight(row.raw,keyword)}</pre>${structuredRow(row,timeline)}<p class="source-path"><span>来源</span>${escapeHTML(row.source)}</p><div class="log-actions"><button data-action="context" data-id="${escapeHTML(String(row.id))}">查看上下文</button><button data-action="verify" data-id="${escapeHTML(String(row.id))}">核验原始压缩包</button>${row.ts!=null?`<button data-action="correlate" data-id="${escapeHTML(String(row.id))}">同 Pod 相邻日志 →</button>`:''}${row.trace && !timeline?`<button data-action="trace" data-id="${escapeHTML(String(row.id))}">追踪流水号</button>`:''}<button data-action="copy" data-id="${escapeHTML(String(row.id))}">复制原文</button><span class="thread-label">${escapeHTML(row.node)}${row.thread?' · '+escapeHTML(row.thread):''}</span></div></article>`;
}
function structuredRow(row,timeline) {
  const fields=[['TraceID',row.trace],['RouteID',row.route_id],['RequestId',row.request_id],['线程编号',row.thread_id],['响应字节',row.response_size],['WSF 模块',row.module],['代码位置',row.code_file?`${row.code_file}:${row.code_line ?? ''} · ${row.code_method || ''}`:row.logger?`${row.logger}:${row.code_line ?? ''}`:'']];
  const tags=fields.filter(([,v])=>v!==''&&v!=null).map(([k,v])=>`<span><b>${k}</b> ${escapeHTML(v)}</span>`).join('');
  let association='';const anchor=state.correlation?.row;
  if(anchor&&!timeline){
    const sameScope=anchor.node===row.node&&anchor.namespace===row.namespace&&anchor.pod===row.pod;
    association=anchor.trace&&row.trace===anchor.trace?'同流水号':sameScope&&anchor.thread&&row.thread===anchor.thread?'同线程候选':sameScope?'相邻时间候选':'其他来源';
  }
  return `<div class="parsed-fields">${tags}${association?`<span class="badge">${association}</span>`:''}${row.route_id||row.request_id?`<button class="text-button" data-action="request-key" data-id="${escapeHTML(String(row.id))}">按请求标识搜索 →</button>`:''}</div>`;
}
function metrics(summary, trace=false) {
  return `<div class="metric-grid"><div class="metric"><span class="metric-label">${trace?'流程记录':'匹配日志'} <span>≡</span></span><span class="metric-value">${number(summary.total)}<small>条</small></span></div><div class="metric"><span class="metric-label">命中节点 <span>▦</span></span><span class="metric-value">${number(summary.nodes)}<small>Node / ${number(summary.pods)} Pod</small></span></div><div class="metric"><span class="metric-label">来源文件 <span>▤</span></span><span class="metric-value">${number(summary.files)}<small>份</small></span></div><div class="metric error"><span class="metric-label">异常记录 <span>!</span></span><span class="metric-value">${number(summary.errors)}<small>ERROR / HTTP ≥400</small></span></div></div>`;
}
function renderResults(result, trace=false) {
  const container = trace ? $('#traceResults') : $('#searchResults');
  const pages = Math.max(1, Math.ceil(result.summary.total/result.size));
  const query = trace ? state.lastTrace.trace : state.lastSearch.q;
  const params = trace ? state.lastTrace : state.lastSearch;
  container.innerHTML = metrics(result.summary,trace) + `<div class="results-toolbar"><div><h2>${trace?'请求时间线':'搜索结果'} <span class="subtle">${number(result.summary.total)} 条命中 · ${result.elapsed_ms} ms · 时间正序</span></h2></div><div class="tool-actions">${result.summary.avg_duration!=null?`<span class="subtle">平均 ${Number(result.summary.avg_duration).toFixed(1)} ms</span>`:''}<a class="text-button" href="/api/export?${escapeHTML(paramsURL(params))}">↓ 导出全部</a></div></div>${trace?'<div class="notice">以下是同一流水号的日志时间线；日志未提供父子 Span 关系，因此不推断服务调用拓扑。各节点时钟偏差可能影响先后顺序。</div>':''}<div class="log-list ${trace?'trace-list':''}">${result.rows.map(row => rowHTML(row,query,trace)).join('')}</div><div class="pagination"><span>显示 ${result.summary.total?(result.page-1)*result.size+1:0}–${Math.min(result.page*result.size,result.summary.total)} / ${number(result.summary.total)} 条，无结果截断</span><div class="page-buttons"><button data-action="page" data-trace="${trace}" data-page="${result.page-1}" ${result.page<=1?'disabled':''}>上一页</button><span>${result.page} / ${pages}</span><button data-action="page" data-trace="${trace}" data-page="${result.page+1}" ${result.page>=pages?'disabled':''}>下一页</button><input type="number" min="1" max="${pages}" value="${result.page}" aria-label="跳转页码" data-page-input="${trace}"><button data-action="jump" data-trace="${trace}">跳转</button></div></div>`;
  if (!result.rows.length) empty(container.querySelector('.log-list'),'没有找到匹配日志','试试减少筛选条件，检查节点、日志类型或时间范围。关键词按连续文本匹配。');
}
async function runSearch(page=1, reuse=false) {
  if (!needDataset()) return;
  const serial = ++state.searchSerial;
  if (!reuse) state.lastSearch=searchParams();
  const snapshot = {...state.lastSearch};
  const button=$('#searchForm button[type="submit"]'); button.disabled=true;button.textContent='正在搜索…';
  const activity=$('#searchActivity');activity.hidden=false;activity.textContent=state.datasets.find(d=>d.id===snapshot.dataset)?.storage_mode==='direct'?'正在扫描所选目录的文本及压缩日志，按筛选范围汇总全部命中…':'正在查询日志索引…';
  try {
    const result=await api('/api/search?'+paramsURL({...snapshot,page}));
    if (serial !== state.searchSerial || snapshot.dataset !== state.dataset) return;
    state.page=page; renderResults(result);
  } catch(error) { toast(error.message); }
  finally { if(serial===state.searchSerial){activity.hidden=true;button.disabled=false;button.innerHTML='搜索日志 <span>↵</span>';} }
}
async function runTrace(page=1,reuse=false) {
  if (!needDataset()) return;
  const trace=$('#traceId').value.trim(); if (!trace) return;
  const serial=++state.traceSerial;
  if (!reuse) {state.lastTrace={dataset:state.dataset,trace};saveUI();}
  const snapshot={...state.lastTrace}; const button=$('#traceForm button'); button.disabled=true;
  const activity=$('#traceActivity');activity.hidden=false;activity.textContent='正在检索完整流水号，汇总跨节点时间线…';
  try {
    const result=await api('/api/search?'+paramsURL({...snapshot,page}));
    if (serial!==state.traceSerial || snapshot.dataset!==state.dataset) return;
    state.tracePage=page; renderResults(result,true);
  } catch(error) { toast(error.message); }
  finally { if(serial===state.traceSerial){activity.hidden=true;button.disabled=false;} }
}
function localInput(ms) { return new Date(ms + 8*3600000).toISOString().slice(0,23).replace('T',' '); }
function correlationBanner(row, windowSeconds, sameThread) {
  $('#correlation').hidden=false;
  $('#correlation').innerHTML=`候选关联：${escapeHTML(row.pod)} · ${escapeHTML(row.time)} 向前 ${windowSeconds + Math.max(0,row.duration||0)/1000} 秒、向后 ${windowSeconds} 秒（向前含 access 耗时）${sameThread?' · 同线程':''}。时间与线程可能被复用，请结合流水号确认。<button data-action="toggle-thread">${sameThread?'取消线程限制':'限定同线程'}</button><button data-action="widen">扩大到前后 60 秒</button>`;
}
async function correlate(row, seconds=5, sameThread=false) {
  setView('search'); $('#searchForm').reset();
  $('#node').value=row.node; updateFilters(); $('#pod').value=row.namespace+'/'+row.pod; updateFilters();
  // Keep REST/WSF and asynchronous callbacks visible, even for HTTP 200.
  $('#kind').value='';
  $('#filterOffset').value='+0800'; $('#start').value=localInput(row.ts-seconds*1000-Math.max(0,row.duration||0)); $('#end').value=localInput(row.ts+seconds*1000);
  $('#thread').value=sameThread?row.thread:''; $('#advanced').open=true;
  state.correlation={row,seconds,sameThread}; correlationBanner(row,seconds,sameThread); updateFilters();
  await runSearch();
}
function renderFiles() {
  if (!state.dataset) return empty($('#fileList'),'还没有日志文件','导入日志包后，这里将显示 Node、Pod、文件名与完整来源。',true);
  const query=$('#fileSearch').value.toLowerCase();
  const files=state.files.filter(f=>[f.source,f.pod,f.node,f.kind,f.logical_filename].join(' ').toLowerCase().includes(query));
  $('#fileList').innerHTML=files.map(f=>`<article class="file-card"><div class="file-card-header"><span class="log-kind">${escapeHTML(f.kind)}</span><strong>${escapeHTML(f.filename)}</strong><span class="badge">${state.datasets.find(d=>d.id===state.dataset)?.storage_mode==='direct'?'按需搜索':number(f.records)+' 条'}</span><button class="text-button" data-action="file" data-file="${f.id}">搜索此文件 →</button></div><div class="file-details"><span>Node：${escapeHTML(f.node)}</span><span>Pod：${escapeHTML(f.namespace+'/'+f.pod)}</span><span>Service：${escapeHTML(f.service)}</span><span>日志文件：${escapeHTML(f.logical_filename||f.filename)}</span></div><p class="source-path">${escapeHTML(f.source)}</p></article>`).join('');
  if(!files.length) empty($('#fileList'),'没有匹配的文件','调整文件名、Pod 或压缩包搜索词。');
}
async function openContext(row) {
  $('#contextSource').textContent=row.source; $('#contextBody').textContent='正在读取上下文…'; $('#contextDialog').showModal();
  try {
    const records=await api('/api/context?id='+encodeURIComponent(row.id));
    $('#contextBody').innerHTML=records.map(r=>`<div class="context-item ${String(r.id)===String(row.id)?'focus':''}"><small>L${r.line}–${r.end_line}${String(r.id)===String(row.id)?' · 当前命中':''}</small><pre class="log-content">${escapeHTML(r.raw)}</pre></div>`).join('');
  } catch(error) { $('#contextBody').textContent=error.message; }
}
function openUpload() { $('#uploadDialog').showModal(); }
function platformUrlError(raw){
  const value=String(raw??'').trim(),example='https://192.0.2.10:31945';
  const formatError='平台地址格式不正确，请填写 http:// 或 https://主机:端口，例如 '+example;
  if(!value)return '请填写平台地址，例如 '+example;
  if(value.length>2000)return '平台地址最多 2000 个字符';
  if(/[\s\u0000-\u001f\u007f\\]/.test(value))return '平台地址中不能含空格、换行或反斜杠，例如 '+example;
  if(!/^https?:\/\//i.test(value))return formatError;
  const body=value.replace(/^https?:\/\//i,''),authority=body.split(/[/?#]/,1)[0],suffix=body.slice(authority.length);
  if(authority.includes('@'))return '平台地址只填写协议、主机和端口；用户名和密码请填在各自的输入框中';
  const address=authority.match(/^(\[[^\]]+\]|[^:\[\]]+)(?::(.*))?$/);
  if(!address)return formatError;
  if(!address[2])return '平台地址缺少端口，请在主机后补上实际端口，例如 '+example;
  if(!/^[0-9]+$/.test(address[2])||Number(address[2])<1||Number(address[2])>65535)return '端口必须是 1–65535 之间的整数，例如 :31945';
  try{const url=new URL(value);if(!url.hostname)return formatError;}
  catch{return formatError;}
  if(suffix==='/')return '平台地址末尾不要加 /，请删除端口后面的 /，例如 '+example;
  if(suffix)return '平台地址只填写到端口，后面不要加 /、路径、查询参数或 #，例如 '+example;
  return '';
}
function validatePlatformUrlField(input,{showEmpty=false,trim=false,focus=false}={}){
  if(trim)input.value=input.value.trim();
  let error=platformUrlError(input.value);
  if(error&&input.id==='collectUrl'&&input.disabled)error+=' 请点击“管理环境”修改后再采集。';
  const visible=Boolean(error&&(showEmpty||input.value.trim()));
  input.setCustomValidity(error);input.setAttribute('aria-invalid',String(visible));
  const message=$('#'+input.id+'Error');message.textContent=visible?error:'';message.hidden=!visible;
  if(error&&focus){
    if(input.disabled)$('#manageEnvironmentsFromCollect').focus();
    else{input.focus();input.reportValidity();}
  }
  return !error;
}
function selectedCollectorEnvironment(){return collectorEnvironments.find(item=>item.id===$('#collectEnvironment').value);}
function applyCollectorEnvironment(){
  const item=selectedCollectorEnvironment(),locked=Boolean(item);
  if(item){$('#collectUrl').value=item.url;$('#collectUser').value=item.user;$('#collectPassword').value='';}
  for(const id of ['collectUrl','collectUser','collectPassword'])$('#'+id).disabled=locked;
  $('#collectPassword').required=!locked;
  $('#collectPassword').placeholder=locked?'已保存，采集时由本机服务安全读取':'请输入平台密码';
  validatePlatformUrlField($('#collectUrl'),{showEmpty:locked});
  saveUI();
}
async function loadCollectorEnvironments(preferred){
  collectorEnvironments=await api('/api/collector/environments');
  const select=$('#collectEnvironment'),current=preferred!==undefined?preferred:select.value;
  select.innerHTML='<option value="">手动填写本次连接</option>'+collectorEnvironments.map(item=>`<option value="${item.id}">${escapeHTML(item.name)} · ${escapeHTML(item.user)}</option>`).join('');
  select.value=collectorEnvironments.some(item=>item.id===current)?current:'';applyCollectorEnvironment();
  return collectorEnvironments;
}
function editEnvironment(item){
  $('#environmentId').value=item?.id||'';$('#environmentName').value=item?.name||'';
  $('#environmentUrl').value=item?.url||'';$('#environmentUser').value=item?.user||'';$('#environmentPassword').value='';
  $('#environmentPassword').required=!item;$('#deleteEnvironment').hidden=!item;
  validatePlatformUrlField($('#environmentUrl'),{showEmpty:Boolean(item)});
  $('#environmentName').focus();
}
function renderEnvironmentList(){
  $('#environmentList').innerHTML=collectorEnvironments.length?collectorEnvironments.map(item=>`<button type="button" class="environment-item" data-environment-id="${item.id}"><strong>${escapeHTML(item.name)}</strong><span>${escapeHTML(item.url)}</span><small>${escapeHTML(item.user)} · ${item.has_password?'密码已保存':'无密码'}</small></button>`).join(''):'<p class="subtle">还没有环境，点击右上角新增。</p>';
}
async function openEnvironmentManager(){
  try{await loadCollectorEnvironments();renderEnvironmentList();editEnvironment(null);$('#environmentDialog').showModal();}
  catch(error){toast(error.message);}
}
async function openCollector() {
  // Keep the form unavailable until refresh finishes, otherwise a late saved
  // environment response can overwrite a newly selected manual connection.
  $('#collectSubmit').disabled=true;
  $('#collectEnvironment').disabled=true;
  $('#collectDialog').showModal();
  try{
    const preferred=$('#collectEnvironment').options.length>1?$('#collectEnvironment').value:savedUI.collector?.environment||'';
    await loadCollectorEnvironments(preferred);
    const capability=await api('/api/collector/capability');
    $('#collectorCapability').textContent=capability.available
      ? `${capability.script} 已就绪；下载后扫描目录，确认范围后可免建索引直接搜索。`
      : capability.reason;
    $('#collectSubmit').disabled=!capability.available;
  }catch(error){$('#collectorCapability').textContent=error.message;$('#collectSubmit').disabled=true;}
  finally{$('#collectEnvironment').disabled=false;}
}
function renderCollection(job){
  lastCollectionJob=job;
  const status=$('#collectionStatus');status.hidden=false;status.classList.toggle('failed',job.state==='failed');status.classList.toggle('complete',job.state==='ready');
  const scope=`${job.pod} · ${job.start} 至 ${job.end}`;
  if(job.state==='collecting'){
    const elapsed=Number(job.elapsed_seconds||0);
    showProgress(status,'平台正在生成并下载 ZIP',`${scope} · 已等待 ${formatDuration(elapsed)} · ${job.message}`);
  }else if(job.state==='scanning'){
    showProgress(status,'ZIP 已下载，正在扫描目录',`${scope} · 确认目录和识别字段后选择搜索方式`);
  }else if(job.state==='review'){
    showProgress(status,'ZIP 目录已就绪，等待确认',`${scope} · 请在导入确认页选择需要的目录和日志文件`,100,'success');
  }else if(job.state==='importing'){
    const p=job.progress||{};
    if(job.storage_mode==='direct'||p.stage==='preparing_direct')showProgress(status,'ZIP 已下载，正在准备直接搜索',`${scope} · ${number(p.files)} 个文件 · ${formatBytes(p.bytes)} · 不建立全文索引`);
    else showProgress(status,'ZIP 已下载，正在解析并建立索引',`${scope} · ${number(p.files)} 个文件 · ${number(p.records)} 条记录 · ${formatBytes(p.bytes)} · ${number(p.records_per_second)} 条/秒`);
  }else if(job.state==='ready') showProgress(status,'采集和导入已完成',`${scope} · ${job.message}`,100,'success');
  else showProgress(status,'采集失败',`${scope} · ${job.message}`,100,'danger');
}
function formatDuration(seconds){
  const value=Math.max(0,Math.floor(Number(seconds)||0)),minutes=Math.floor(value/60),rest=value%60;
  return minutes?`${minutes} 分 ${rest} 秒`:`${rest} 秒`;
}
async function pollCollection(identifier){
  const serial=++state.collectionSerial;
  try{
    const job=await api('/api/collector/status?id='+encodeURIComponent(identifier));
    if(serial!==state.collectionSerial)return;
    renderCollection(job);
    if(job.state==='review'){
      localStorage.removeItem(COLLECT_JOB_KEY);
      await refreshDatasets();
      if(job.dataset_id)window.LogScopeImports?.open(job.dataset_id);
    }else if(job.state==='ready'){
      localStorage.removeItem(COLLECT_JOB_KEY);await refreshDatasets(job.dataset_id);setView('search');toast('日志采集和导入完成');
    }else if(job.state==='failed'){
      localStorage.removeItem(COLLECT_JOB_KEY);toast(job.message);void refreshDatasets().catch(()=>{});
      if(job.dataset_id)window.LogScopeImports?.open(job.dataset_id);
    }else setTimeout(()=>{if(serial===state.collectionSerial)pollCollection(identifier);},1200);
  }catch(error){
    if(serial!==state.collectionSerial)return;
    if(error.status===404){localStorage.removeItem(COLLECT_JOB_KEY);$('#collectionStatus').textContent='采集任务已不存在；已下载的日志包可在导入任务列表查看。';return;}
    $('#collectionStatus').hidden=false;$('#collectionStatus').textContent='采集状态暂不可用，稍后自动重试。任务与已填写参数仍保留。';
    setTimeout(()=>{if(serial===state.collectionSerial)pollCollection(identifier);},5000);
  }
}
async function startCollection(){
  if($('#collectSubmit').disabled)return;
  if(!validatePlatformUrlField($('#collectUrl'),{showEmpty:true,trim:true,focus:true}))return;
  const button=$('#collectSubmit');button.disabled=true;button.classList.add('is-loading');button.textContent='正在启动…';
  try{
    const result=await api('/api/collector/start',{environment_id:$('#collectEnvironment').value,pod:$('#collectPod').value,start:$('#collectStart').value,end:$('#collectEnd').value,
      url:$('#collectUrl').value,user:$('#collectUser').value,password:$('#collectPassword').value,headless:$('#collectHeadless').value,
      timeout:$('#collectTimeout').value,poll:$('#collectPoll').value,encoding:$('#collectEncoding').value,
      offset:$('#collectOffset').value,unit:$('#collectUnit').value});
    $('#collectPassword').value='';saveUI();$('#collectDialog').close();renderCollection(result);
    localStorage.setItem(COLLECT_JOB_KEY,result.id);toast('采集脚本已启动');pollCollection(result.id);
  }catch(error){$('#collectorCapability').textContent=error.message;toast(error.message);}
  finally{button.disabled=false;button.classList.remove('is-loading');button.textContent='开始采集 →';}
}
function openDeleteDataset() {
  const dataset=state.datasets.find(item=>item.id===state.dataset);
  if(!dataset)return toast('请先选择要删除的日志包');
  $('#deleteDialog').dataset.id=dataset.id;
  $('#compactAfterDelete').checked=false;
  $('#deleteDatasetInfo').textContent=`${dataset.name} · ${dataset.storage_mode==='direct'?'免建索引 · '+number(dataset.files)+' 份文件':number(dataset.records)+' 条记录'} · 原始 ZIP ${formatBytes(dataset.archive_bytes)}`;
  $('#deleteDialog').showModal();
}
let selectedFile;
function chooseFile(file) { if(!file) return; selectedFile=file; $('#chosenName').textContent=`${file.name} · ${(file.size/1024/1024).toFixed(2)} MB`; }
async function upload(file) {
  if(!file || !file.name.toLowerCase().endsWith('.zip')) return toast('请选择 ZIP 文件');
  if($('#uploadSubmit').disabled)return;
  const button=$('#uploadSubmit'); button.disabled=true; showProgress($('#uploadProgress'),'准备上传 ZIP','正在建立本机连接…',0);
  try {
    const params={name:file.name,encoding:$('#encoding').value,offset:$('#importOffset').value,unit:$('#durationUnit').value};
    const result=await new Promise((resolve,reject)=>{
      const xhr=new XMLHttpRequest(); xhr.open('POST','/api/upload?'+paramsURL(params)); xhr.setRequestHeader('Content-Type','application/zip');
      xhr.upload.onprogress=e=>{if(e.lengthComputable)showProgress($('#uploadProgress'),'正在上传 ZIP',`${formatBytes(e.loaded)} / ${formatBytes(e.total)}`,e.loaded/e.total*100);};
      xhr.upload.onload=()=>showProgress($('#uploadProgress'),'ZIP 上传完成','正在提交目录扫描任务…',100,'success');
      xhr.onload=()=>{try{const r=JSON.parse(xhr.responseText); xhr.status>=200&&xhr.status<300?resolve(r):reject(new Error(r.error||'上传失败'));}catch{reject(new Error('上传响应异常'));}};
      xhr.onerror=()=>reject(new Error('上传失败，请检查本地服务是否仍在运行')); xhr.send(file);
    });
    $('#uploadDialog').close(); $('#uploadProgress').innerHTML=''; toast('上传完成，正在扫描目录；确认后可直接搜索');
    void refreshDatasets().catch(()=>{});
    window.LogScopeImports?.open(result.id);
  }catch(error){showProgress($('#uploadProgress'),'上传失败',error.message,100,'danger');}
  finally{button.disabled=false;}
}
$('#uploadFile').addEventListener('change',e=>chooseFile(e.target.files[0]));
$('#dropzone').addEventListener('dragover',e=>{e.preventDefault();$('#dropzone').classList.add('dragging');});
$('#dropzone').addEventListener('dragleave',()=>$('#dropzone').classList.remove('dragging'));
$('#dropzone').addEventListener('drop',e=>{e.preventDefault();$('#dropzone').classList.remove('dragging');chooseFile(e.dataTransfer.files[0]);$('#uploadFile').required=false;});
$('#uploadForm').addEventListener('submit',e=>{e.preventDefault();upload(selectedFile);});
$('#collectForm').addEventListener('submit',e=>{e.preventDefault();startCollection();});
for(const id of ['collectUrl','environmentUrl']){
  const input=$('#'+id);
  input.addEventListener('input',()=>validatePlatformUrlField(input,{showEmpty:true}));
  input.addEventListener('blur',()=>{validatePlatformUrlField(input,{showEmpty:true,trim:true});if(id==='collectUrl')saveUI();});
  input.addEventListener('invalid',()=>validatePlatformUrlField(input,{showEmpty:true,trim:true}));
}
$('#collectEnvironment').addEventListener('change',applyCollectorEnvironment);
for(const id of ['sideEnvironments','topEnvironments','manageEnvironmentsFromCollect'])$('#'+id).addEventListener('click',()=>{if(id==='manageEnvironmentsFromCollect')$('#collectDialog').close();openEnvironmentManager();});
$('#newEnvironment').addEventListener('click',()=>editEnvironment(null));
$('#environmentList').addEventListener('click',event=>{const button=event.target.closest('[data-environment-id]');if(button)editEnvironment(collectorEnvironments.find(item=>item.id===button.dataset.environmentId));});
$('#environmentForm').addEventListener('submit',async event=>{
  event.preventDefault();
  if(!validatePlatformUrlField($('#environmentUrl'),{showEmpty:true,trim:true,focus:true}))return;
  try{
    const saved=await api('/api/collector/environments',{id:$('#environmentId').value,name:$('#environmentName').value,url:$('#environmentUrl').value,user:$('#environmentUser').value,password:$('#environmentPassword').value});
    await loadCollectorEnvironments(saved.id);renderEnvironmentList();editEnvironment(saved);toast('采集环境已保存');
  }catch(error){toast(error.message);}
});
$('#deleteEnvironment').addEventListener('click',async()=>{
  const id=$('#environmentId').value;if(!id||!confirm('确定删除这个采集环境吗？'))return;
  try{await api('/api/collector/environments/delete',{id});await loadCollectorEnvironments();renderEnvironmentList();editEnvironment(null);toast('采集环境已删除');}
  catch(error){toast(error.message);}
});
$('#searchForm').addEventListener('submit',e=>{e.preventDefault();runSearch();});
$('#traceForm').addEventListener('submit',e=>{e.preventDefault();runTrace();});
$('#dataset').addEventListener('change',async()=>{state.dataset=$('#dataset').value;state.files=[];saveUI();try{await refreshDatasets(state.dataset);}catch(error){toast(error.message);}});
$('#refresh').addEventListener('click',()=>refreshDatasets().catch(e=>toast(e.message)));
for(const id of ['node','pod','service','kind','logicalFilename'])$('#'+id).addEventListener('change',updateFilters);
$('#resetFilters').addEventListener('click',()=>{$('#searchForm').reset();state.correlation=null;$('#correlation').hidden=true;updateFilters();saveUI();});
$('#searchForm').addEventListener('input',saveUI);$('#searchForm').addEventListener('change',saveUI);
$('#advanced').addEventListener('toggle',saveUI);
$('#traceId').addEventListener('input',saveUI);
$$('[data-paste-time]').forEach(button=>button.addEventListener('click',async()=>{
  const input=$('#'+button.dataset.pasteTime);
  try { input.value=(await navigator.clipboard.readText()).trim();input.focus();saveUI(); }
  catch { input.focus();toast('浏览器未允许读取剪贴板，请在输入框按 Ctrl+V 粘贴'); }
}));
$('#fileSearch').addEventListener('input',()=>{renderFiles();saveUI();});
for(const id of ['sideUpload','topUpload'])$('#'+id).addEventListener('click',openUpload);
for(const id of ['sideCollect','topCollect'])$('#'+id).addEventListener('click',openCollector);
for(const id of ['collectPod','collectStart','collectEnd','collectUrl','collectUser','collectHeadless','collectTimeout','collectPoll','collectEncoding','collectOffset','collectUnit'])$('#'+id).addEventListener('input',saveUI);
$('#deleteDataset').addEventListener('click',openDeleteDataset);
$('#confirmDeleteDataset').addEventListener('click',async()=>{
  const id=$('#deleteDialog').dataset.id,compact=$('#compactAfterDelete').checked,button=$('#confirmDeleteDataset');button.disabled=true;
  try{
    await api('/api/datasets/delete',{dataset:id,compact});$('#deleteDialog').close();
    if(state.dataset===id){state.dataset='';state.files=[];clearResults();}saveUI();
    toast(compact?'正在删除并压缩整个数据库，可能需要数分钟':'正在快速删除日志包，空闲空间将供后续导入复用');
    const poll=async()=>{
      try{const all=await refreshDatasets();const item=all.find(d=>d.id===id);
        if(item?.state==='deleting')setTimeout(poll,1000);
        else if(item)toast(item.error||'删除失败');
        else toast(compact?'日志包已删除，数据库压缩完成':'日志包及索引已快速删除；数据库空闲页可供后续导入复用');
      }catch(error){toast(error.message);}
    };await poll();
  }catch(error){toast(error.message);}
  finally{button.disabled=false;}
});
$$('.nav').forEach(button=>button.addEventListener('click',()=>setView(button.dataset.view)));
$$('.close').forEach(button=>button.addEventListener('click',()=>button.closest('dialog').close()));
document.addEventListener('keydown',e=>{if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='k'){e.preventDefault();setView('search');$('#query').focus();}});
document.addEventListener('click',async e=>{
  const button=e.target.closest('[data-action]'); if(!button)return;
  const row=state.rows.get(button.dataset.id); const action=button.dataset.action;
  try {
    if(action==='upload')openUpload();
    if(action==='context')await openContext(row);
    if(action==='verify'){
      $('#contextSource').textContent=row.source;$('#contextBody').textContent='正在回读原始压缩包，请稍候…';$('#contextDialog').showModal();
      const result=await api('/api/verify?id='+encodeURIComponent(row.id));
      $('#contextBody').innerHTML='<div class="notice">'+escapeHTML(result.available?(result.verified?'核验通过：原始文件对应行与搜索原文一致。':'核验不一致：请检查原始包，以下展示回读原文。'):result.reason)+'</div>'+(result.available?'<pre class="log-content">'+escapeHTML(result.raw)+'</pre>':'');
    }
    if(action==='correlate')await correlate(row);
    if(action==='request-key'){setView('search');$('#searchForm').reset();updateFilters();$('#requestKey').value=row.route_id||row.request_id;$('#advanced').open=true;state.correlation=null;$('#correlation').hidden=true;await runSearch();}
    if(action==='trace'){setView('trace');$('#traceId').value=row.trace;await runTrace();}
    if(action==='copy'){await navigator.clipboard.writeText(row.raw);toast('原文已复制');}
    if(action==='page'||action==='jump'){
      const trace=button.dataset.trace==='true';
      let page=Number(button.dataset.page);
      if(action==='jump') { const input=$(`[data-page-input="${trace}"]`);page=Math.max(1,Math.min(Number(input.max),Number(input.value)||1)); }
      await (trace?runTrace(page,true):runSearch(page,true));
    }
    if(action==='file'){
      const file=state.files.find(f=>f.id===Number(button.dataset.file));setView('search');$('#searchForm').reset();$('#node').value=file.node;updateFilters();$('#pod').value=file.namespace+'/'+file.pod;updateFilters();$('#kind').value=file.kind;$('#filename').value=file.filename;
      $('#correlation').hidden=true;state.correlation=null;state.lastSearch={...searchParams(),file_id:file.id};await runSearch(1,true);
    }
    if(action==='toggle-thread'&&state.correlation){const c=state.correlation;if(!c.row.thread)return toast('该日志没有可识别的线程');await correlate(c.row,c.seconds,!c.sameThread);}
    if(action==='widen'&&state.correlation){const c=state.correlation;await correlate(c.row,60,c.sameThread);}
  }catch(error){toast(error.message);}
});
// Restore drafts before any network request: maintenance must not wipe local UI state.
for (const element of $('#searchForm').elements) {
  const key = element.name || element.id;
  if (savedUI.search?.[key] === undefined) continue;
  if (['node','pod','service','kind','logical_filename'].includes(key)) {
    const value = String(savedUI.search[key] || '');
    if (value) element.add(new Option(value, value));
    element.value = value;
  } else if (element.type === 'checkbox') element.checked = Boolean(savedUI.search[key]);
  else element.value = savedUI.search[key];
}
$('#advanced').open = Boolean(savedUI.advanced);
$('#traceId').value = savedUI.trace || '';
$('#fileSearch').value = savedUI.fileSearch || '';
const initialCollector = savedUI.collector || {};
for(const [id,key] of [['collectPod','pod'],['collectStart','start'],['collectEnd','end'],['collectUrl','url'],['collectUser','user'],['collectHeadless','headless'],['collectTimeout','timeout'],['collectPoll','poll'],['collectEncoding','encoding'],['collectOffset','offset'],['collectUnit','unit']])if(initialCollector[key]!==undefined)$('#'+id).value=initialCollector[key];
state.view = savedUI.view || 'search';
state.uiRestored = true;
clearResults();
// A zero-delay timer can run while a later deferred module is still downloading.
// Publish the restored view only after all deferred modules registered listeners.
const restoreInitialView = () => setView(state.view);
if (document.readyState === 'complete') restoreInitialView();
else document.addEventListener('DOMContentLoaded', restoreInitialView, {once:true});
$('#datasetLoadRetry').addEventListener('click', () => { void refreshDatasets().catch(() => {}); });
let importResumeTimer;
document.addEventListener('logscope:datasets', event => {
  clearTimeout(importResumeTimer);
  if(event.detail?.some(dataset => ['scanning','importing','deleting'].includes(dataset.state))) importResumeTimer = setTimeout(() => { void refreshDatasets().catch(() => {}); }, 1500);
  // Collection polling stops at review; subsequent import progress belongs to
  // the dataset and must replace the old "waiting for confirmation" banner.
  if(lastCollectionJob?.dataset_id&&['review','importing'].includes(lastCollectionJob.state)){
    const row=event.detail?.find(dataset=>dataset.id===lastCollectionJob.dataset_id);
    if(!row||['expired','deleting'].includes(row.state)){lastCollectionJob=null;$('#collectionStatus').hidden=true;}
    else if(['review','importing','ready','failed'].includes(row.state))renderCollection({...lastCollectionJob,state:row.state,progress:row.progress,storage_mode:row.storage_mode,message:row.state==='ready'?'目录已确认，日志已可搜索。':row.error||lastCollectionJob.message});
  }
});
const initialCollectionJob=localStorage.getItem(COLLECT_JOB_KEY);if(initialCollectionJob)pollCollection(initialCollectionJob);
void refreshDatasets(state.dataset).catch(() => {});
