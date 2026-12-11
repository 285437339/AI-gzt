const { _electron: electron } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-banana-'));
const env = { ...process.env, APPDATA: profile, LOCALAPPDATA: profile };
delete env.ELECTRON_RUN_AS_NODE;
const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

(async () => {
  const app = await electron.launch({
    executablePath: process.env.WORKBENCH_TEST_EXE || require('electron'),
    args: [...(process.env.WORKBENCH_TEST_EXE ? [] : [root]), '--user-data-dir=' + path.join(profile, 'electron')], env
  });
  try {
    const page = await app.firstWindow();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.waitForSelector('#customTemplateSelect');

    const bodies = [];
    const layers = await Promise.all(Array.from({ length: 8 }, async (_, r) => {
      const png = await require('sharp')({ create: { width: 2, height: 2, channels: 4, background: { r: r * 30, g: 10, b: 20, alpha: 0.5 } } }).png().toBuffer();
      return { url: 'data:image/png;base64,' + png.toString('base64') };
    }));
    let splitCalls = 0;
    // Every upstream call is mocked; the real Grsai API is never contacted.
    await page.route('**/v1/api/generate', async route => {
      let body = {};
      try { body = JSON.parse(route.request().postData() || '{}'); } catch {}
      bodies.push(body);
      if (body.model === 'nano-banana-3') {
        if (!body.prompt.includes('拆分')) return route.fulfill({ json: { status: 'succeeded', results: [layers[0]] } });
        splitCalls++;
        const data = splitCalls === 1 ? { id: 'split', status: 'running' } : { status: 'succeeded', results: layers.slice(0, 2) };
        return route.fulfill({ json: data });
      }
      await route.fulfill({ json: { id: 'grs-task-' + bodies.length, status: 'running', progress: 10 } });
    });
    await page.route('**/v1/api/result*', async route => {
      if (route.request().url().includes('id=split')) return route.fulfill({ json: { data: { status: 'succeeded', results: layers } } });
      await route.fulfill({ json: { id: 'grs-task-1', status: 'succeeded', progress: 100, results: [{ url: 'data:image/png;base64,' + PIXEL }] } });
    });

    await page.evaluate(() => {
      const select = document.querySelector('#apiPlatform');
      select.value = 'grsai';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      apiKey.value = 'test-only';
    });

    const reference = await require('sharp')({ create: { width: 64, height: 48, channels: 3, background: '#2277cc' } }).png().toBuffer();
    await page.locator('#file').setInputFiles({ name: 'banana-ref.png', mimeType: 'image/png', buffer: reference });
    await page.waitForFunction(() => refs[0]?.startsWith('/cache-media/'));
    // The UI keeps references as local cache paths; the upstream API cannot read them.
    assert.match(await page.evaluate(() => refs[0]), /^\/cache-media\/references\//);

    for (const model of ['nano-banana-2', 'nano-banana-2.1', 'gpt-image-2.5-sunburst']) {
      await page.evaluate(value => {
        const select = document.querySelector('#model');
        select.value = value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      }, model);
      await page.locator('#fields textarea').first().fill('参考图转换测试 ' + model);
      const expected = bodies.length + 1;
      await page.locator('#submit').click();
      for (let waited = 0; bodies.length < expected && waited < 20000; waited += 250) await page.waitForTimeout(250);
      assert.equal(bodies.length, expected, `${model} 未提交生成请求`);
      const body = bodies.at(-1);
      assert.equal(body.model, model);
      assert.equal(body.replyType, 'async');
      assert.equal(body.images.length, 1);
      // Both models must upload the reference as a data URL instead of a local path.
      assert.match(body.images[0], /^data:image\/(jpeg|png);base64,/, `${model} 参考图必须以 data URL 提交`);
      assert.equal((body.images[0] || '').startsWith('/cache-media/'), false, `${model} 不能把本地缓存路径发给上游`);
    }

    await page.locator('#quantity').selectOption('4');
    await page.locator('#model').selectOption('nano-banana-3');
    assert.equal(await page.locator('#quantity').isVisible(), false);
    await page.locator('#fields textarea').first().fill('将参考图拆分成透明图层');
    for (const count of [8, 2]) {
      await page.locator('#submit').click();
      await page.waitForFunction(n => tasks[0].model === 'nano-banana-3' && tasks[0].outputs.length === n && tasks[0].outputs.every(o => o.sourceImage?.startsWith('/generated-media/')), count);
      const card = page.locator('#list .task').first();
      await card.locator('.result-output img').nth(count - 1).waitFor();
      assert.equal(await card.locator('.result-output img').count(), count);
      const originals = await page.evaluate(() => tasks[0].outputs.map(output => new URL(output.sourceImage, location.href).href));
      for (const [index, url] of originals.entries()) {
        const saved = await page.request.get(url);
        assert.ok(saved.ok());
        assert.deepEqual(await saved.body(), Buffer.from(layers[index].url.split(',')[1], 'base64'));
      }
      assert.match(bodies.at(-1).prompt, /拆分.*透明/);
      assert.match(bodies.at(-1).images[0], /^data:image\//);
      assert.ok(['1K','2K','4K'].includes(bodies.at(-1).imageSize));
    }
    assert.equal(splitCalls, 2, '每次点击仅调用一次拆层接口');
    await page.locator('#model').selectOption({ label: 'nano-banana-3 · 生图' });
    assert.equal(await page.locator('#quantity').isVisible(), true);
    await page.evaluate(() => deleteReference(0));
    await page.locator('#fields textarea').first().fill('一朵白色山茶花');
    await page.locator('#quantity').selectOption('2');
    const before = bodies.length;
    const expectedPrompt = await page.evaluate(() => promptFromValues(readValues()));
    await page.locator('#submit').click();
    await page.waitForFunction(() => tasks[0].prompt.includes('山茶花') && tasks[0].status === 'succeeded');
    assert.equal(bodies.length - before, 2);
    for (const request of bodies.slice(before)) {
      assert.equal(request.model, 'nano-banana-3');
      assert.equal(request.prompt, expectedPrompt);
      assert.deepEqual(request.images, []);
    }
    assert.equal(await page.evaluate(() => tasks[0].outputs.length), 2);
    assert.deepEqual(errors, []);
    console.log('PASS: Grsai 参考图提交、单次拆层、即时与轮询结果、逐层透明 PNG 原图保存（模拟接口）。');
  } finally { await app.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
