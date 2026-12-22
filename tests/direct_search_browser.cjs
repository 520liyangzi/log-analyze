// Generated nested ZIPs exercise direct mode through real UI and HTTP APIs.
// Run tests/import_browser_server.py first; no real model or private logs required.
const {chromium} = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const assert = require('node:assert/strict');
const origin = process.env.LOGSCOPE_TEST_URL || 'http://127.0.0.1:8880';
const fixture = path.resolve('test-results/direct-search-fixture.zip');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

function generateFixture() {
  fs.mkdirSync(path.dirname(fixture), {recursive:true});
  execFileSync(process.env.PYTHON || 'python', ['-c', String.raw`
import gzip, io, sys, zipfile
from pathlib import Path

def line(message, trace='9124859898865451127', second='30'):
    return f'[2026-12-18 15:15:{second}.243 +0800] [{trace}] [{trace}] [INFO] [http-nio-uds-exec-9] [Example.java] [com.example] [run] [125] {message}\n'
with zipfile.ZipFile(sys.argv[1], 'w', zipfile.ZIP_DEFLATED) as outer:
    for node, pod in [('node-a','pod-a'),('node-b','pod-b')]:
        payload = io.BytesIO()
        prefix = f'ns_{pod}/service/{pod}-service/log/'
        with zipfile.ZipFile(payload, 'w', zipfile.ZIP_DEFLATED) as inner:
            inner.writestr(prefix+'root.log', line('direct-root-live' if node=='node-a' else 'direct-root-second'))
            if node=='node-a':
                inner.writestr(prefix+'root_20261218121615688+0800.log.gz', gzip.compress(line('direct-root-archive', second='29').encode()))
                inner.writestr(prefix+'root_temp.log', line('direct-temp-live',trace='temp-request'))
                inner.writestr(prefix+'root_temp.log.1.gz', gzip.compress(line('direct-temp-archive',trace='temp-request',second='28').encode()))
                inner.writestr(prefix+'access.log','2026-12-18 15:15:30,243 INFO 162 [http-nio-uds-exec-9][ROOT][][c.example.Access 28] "GET /api/direct HTTP/1.1" 500 14 - 3\n')
        outer.writestr(node+'.zip',payload.getvalue())
`, fixture], {stdio:'pipe'});
}

async function search(page) {
  const [response] = await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === '/api/search'),
    page.locator('#searchForm button[type="submit"]').click(),
  ]);
  assert.equal(response.ok(), true, await response.text());
  await page.locator('#searchForm button[type="submit"]:not([disabled])').waitFor();
  return response.json();
}

(async () => {
  generateFixture();
  const browser = await chromium.launch({headless:true});
  const page = await browser.newPage({viewport:{width:1440,height:1050}});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(20000);
  try {
    for(let attempt=0;;attempt++) {
      try {await page.goto(origin);break;} catch(error) {if(attempt===20)throw error;await pause(500);}
    }
    await page.locator('#topUpload').click();
    await page.locator('#uploadFile').setInputFiles(fixture);
    await page.locator('#uploadSubmit').click();
    await page.locator('#importLayoutDialog[open]').waitFor();
    await page.locator('#layoutConfirm:not([disabled])').waitFor();
    const dataset = await page.locator('#layoutTaskPicker').inputValue();
    assert.equal(await page.locator('#layoutStorageMode').inputValue(),'direct');
    assert.match(await page.locator('#layoutConfirm').innerText(),/直接搜索/);
    // Both choices persist as local drafts; returning to direct must not build an index.
    await page.locator('#layoutStorageMode').selectOption('indexed');
    assert.match(await page.locator('#layoutConfirm').innerText(),/建立索引/);
    await page.locator('#layoutStorageMode').selectOption('direct');
    await page.waitForFunction(id => JSON.parse(localStorage.getItem('logscope.import-draft.v1.'+id)||'{}').storage_mode==='direct',dataset);
    await page.locator('#importLayoutDialog .close').click();
    await page.reload();
    await page.locator(`[data-import-open="${dataset}"]`).click();
    await page.locator('#layoutConfirm:not([disabled])').waitFor();
    assert.equal(await page.locator('#layoutStorageMode').inputValue(),'direct');
    await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname==='/api/imports/draft' && r.request().method()==='POST'),
      page.locator('#layoutSave').click(),
    ]);
    await page.locator('#layoutConfirm:not([disabled])').waitFor();
    let searchRequests=0;
    page.on('request', request => {if(new URL(request.url()).pathname==='/api/search')searchRequests++;});
    const [confirmed] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname==='/api/imports/confirm' && r.request().method()==='POST'),
      page.locator('#layoutConfirm').click(),
    ]);
    assert.equal(confirmed.request().postDataJSON().storage_mode,'direct');
    await page.locator('#importLayoutDialog').waitFor({state:'hidden'});
    await page.waitForFunction(id=>document.querySelector('#dataset').value===id,dataset);
    assert.match(await page.locator('#datasetInfo').innerText(),/免建索引/);
    assert.doesNotMatch(await page.locator('#datasetInfo').innerText(),/0 条记录/);
    assert.equal(searchRequests,0,'choosing a ready direct dataset must not trigger a full background scan');
    const files=await (await page.request.get(origin+'/api/files?dataset='+dataset)).json();
    assert.equal(files.filter(file=>file.logical_filename==='root.log').length,3);
    assert.equal(files.filter(file=>file.logical_filename==='root_temp.log').length,2);
    await page.locator('#logicalFilename').selectOption('root.log');
    await page.locator('#query').fill('direct-');
    let releaseSearch;
    const gate=new Promise(resolve=>{releaseSearch=resolve;});
    await page.route('**/api/search?**',async route=>{await gate;await route.continue();},{times:1});
    const pending=search(page);
    await page.locator('#searchActivity').waitFor({state:'visible'});
    assert.match(await page.locator('#searchActivity').innerText(),/压缩日志/);
    releaseSearch();
    let result=await pending;
    assert.equal(result.summary.total,3);
    assert.equal(await page.locator('#searchResults .log-row').count(),3);
    assert.match(String(result.rows[0].id),/^direct:/);
    await page.locator('#searchResults [data-action="context"]').first().click();
    await page.locator('#contextBody .context-item.focus').waitFor();
    assert.match(await page.locator('#contextBody').innerText(),/direct-root/);
    await page.locator('#contextDialog .close').click();
    await page.locator('#searchResults [data-action="verify"]').first().click();
    await page.locator('#contextBody').filter({hasText:'核验通过'}).waitFor();
    await page.locator('#contextDialog .close').click();

    const firstNode=files.find(file=>file.filename.includes('+0800')).node;
    await page.locator('#node').selectOption(firstNode);
    result=await search(page);
    assert.equal(result.summary.total,2);
    await page.locator('#logicalFilename').selectOption('root_temp.log');
    result=await search(page);
    assert.equal(result.summary.total,2);
    assert(result.rows.every(row=>row.filename.startsWith('root_temp')));
    // The choice and input survive refresh, with no automatic scan.
    await page.reload();
    await page.waitForFunction(()=>document.querySelector('#logicalFilename').value==='root_temp.log');
    assert.equal(await page.locator('#query').inputValue(),'direct-');
    assert.equal(await page.locator('#node').inputValue(),firstNode);
    await page.locator('#logicalFilename').selectOption('root.log');
    await page.locator('#advanced summary').click();
    await page.locator('#filename').fill('*+0800.log.gz');
    result=await search(page);
    assert.equal(result.summary.total,1);
    assert.match(result.rows[0].filename,/root_20261218121615688\+0800\.log\.gz/);
    const exported=await page.request.get(origin+await page.locator('#searchResults a[href^="/api/export"]').getAttribute('href'));
    assert.equal(exported.ok(),true);
    assert.match(await exported.text(),/direct-root-archive/);
    await page.locator('#searchResults [data-action="trace"]').click();
    await page.locator('#traceResults .log-list').filter({hasText:'direct-root-second'}).waitFor();
    assert.equal(await page.locator('#traceResults .log-row').count(),3);
    await page.locator('[data-view="files"]').click();
    assert.match(await page.locator('#fileList').innerText(),/按需搜索/);
    assert.doesNotMatch(await page.locator('#fileList').innerText(),/0 条/);
    const archived=page.locator('.file-card').filter({hasText:'root_20261218121615688+0800.log.gz'});
    await archived.locator('[data-action="file"]').click();
    await page.locator('#searchResults .log-row').filter({hasText:'direct-root-archive'}).waitFor();
    assert.equal(await page.locator('#searchResults .log-row').count(),1);
    await page.locator('#searchResults [data-action="correlate"]').click();
    await page.locator('#correlation').waitFor({state:'visible'});
    await page.locator('#searchForm button[type="submit"]:not([disabled])').waitFor();
    assert.match(await page.locator('#searchResults').innerText(),/direct-temp/);
    await page.screenshot({path:'test-results/direct-search-desktop.png',fullPage:true});
    await page.setViewportSize({width:390,height:844});
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
    await page.screenshot({path:'test-results/direct-search-mobile.png',fullPage:true});
    assert.deepEqual(errors,[]);
    console.log('Direct-search browser regression passed: mode/draft, no background scan, rotated gzip classification, combined filters, persistence, source context, verification, trace, file selection and export.');
  } catch(error) {
    await page.screenshot({path:'test-results/direct-search-failure.png',fullPage:true});
    throw error;
  } finally {await browser.close();}
})().catch(error=>{console.error(error);process.exit(1);});
