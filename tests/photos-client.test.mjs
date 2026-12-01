import test from 'node:test';
import assert from 'node:assert/strict';
import { preparePhoto, calculatePhotoSize, PHOTO_LIMITS, PhotoError } from '../public/photos.mjs';

function photo(bytes = [0xff, 0xd8, 0xff, 0xd9], type = 'image/jpeg', name = 'gift.jpg') {
  const file = new Blob([new Uint8Array(bytes)], { type });
  Object.defineProperty(file, 'name', { value: name });
  return file;
}

function png(width, height) {
  const bytes = new Uint8Array(24);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
  bytes.set([73, 72, 68, 82], 12);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width); view.setUint32(20, height);
  return photo(bytes, 'image/png', 'gift.png');
}

function heic() {
  return photo([0,0,0,20,102,116,121,112,104,101,105,99,0,0,0,0,104,101,105,99], 'image/heic', 'gift.heic');
}

function install(t, name, value) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  t.after(() => { if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name]; });
}

function browser(t, options = {}) {
  const calls = { decode: [], fill: [], draw: [], encode: [], close: 0, revoked: [], created: [] };
  const bitmap = { width: options.width ?? 4000, height: options.height ?? 3000, close() { calls.close++; } };
  install(t, 'createImageBitmap', async (file, settings) => {
    calls.decode.push({ file, settings });
    if (options.decodeError) throw new Error('decode failed');
    return bitmap;
  });
  install(t, 'Image', undefined);
  const context = {
    fillStyle: '',
    fillRect(...args) { calls.fill.push({ style: this.fillStyle, args }); },
    drawImage(...args) { calls.draw.push(args); if (options.drawError) throw new Error('cannot draw'); },
  };
  const canvas = {
    width: 0, height: 0,
    getContext(kind, settings) { assert.equal(kind, '2d'); assert.equal(settings.alpha, false); return options.noContext ? null : context; },
    toBlob(callback, type, quality) {
      calls.encode.push({ width:this.width, height:this.height, type, quality });
      if (options.encodeError) throw new Error('encoder failed');
      if (options.nullBlob) return callback(null);
      const size = typeof options.outputSize === 'function' ? options.outputSize(calls.encode.length) : options.outputSize ?? 2048;
      callback(new Blob([new Uint8Array(size)], { type: options.outputType || type }));
    },
  };
  install(t, 'document', { createElement(tag) { assert.equal(tag,'canvas'); return canvas; } });
  return { calls, bitmap, canvas, context };
}

const rejectsCode = (promise, code) => assert.rejects(promise, error => error instanceof PhotoError && error.code === code);

test('photo sizing preserves portrait and landscape proportions without enlarging', () => {
  assert.deepEqual(calculatePhotoSize(4000,3000), {width:1600,height:1200});
  assert.deepEqual(calculatePhotoSize(1200,4000), {width:480,height:1600});
  assert.deepEqual(calculatePhotoSize(800,600), {width:800,height:600});
  assert.deepEqual(calculatePhotoSize(8000,7500), {width:1600,height:1500});
  for (const pair of [[0,30],[-1,20],[2.5,10],[Infinity,1],[8000,8000]]) {
    assert.throws(()=>calculatePhotoSize(...pair), error=>error.code==='PHOTO_DIMENSIONS');
  }
});

test('empty and oversized inputs are rejected before reading or decoding', async t => {
  const { calls } = browser(t);
  await rejectsCode(preparePhoto(new Blob()),'INVALID_PHOTO');
  await rejectsCode(preparePhoto({size:PHOTO_LIMITS.maxInputBytes+1,arrayBuffer(){throw new Error('must not read');}}),'INPUT_TOO_LARGE');
  assert.equal(calls.decode.length,0);
});

test('rejects SVG, disguised text, and unsupported binary formats before decoding', async t => {
  const { calls } = browser(t);
  for (const file of [photo([0xff,0xd8,0xff],'image/svg+xml','gift.svg'), photo([0xff,0xd8,0xff],'image/jpeg','gift.svgz'),photo(new TextEncoder().encode('<svg></svg>'),'image/jpeg'),photo([1,2,3,4],'application/pdf')]) {
    await rejectsCode(preparePhoto(file),'UNSUPPORTED_PHOTO');
  }
  assert.equal(calls.decode.length,0);
});

test('accepts JPEG, PNG, GIF, and WebP raster signatures and emits fresh JPEGs', async t => {
  const { calls } = browser(t);
  const files = [photo(),png(4000,3000),photo([71,73,70,56,57,97,10,0,10,0],'image/gif','gift.gif'),photo([82,73,70,70,4,0,0,0,87,69,66,80],'image/webp','gift.webp')];
  for (const file of files) {
    const output = await preparePhoto(file);
    assert.equal(output.type,'image/jpeg');
    assert.notEqual(output,file);
    assert.ok(output.size <= PHOTO_LIMITS.maxOutputBytes);
  }
  assert.equal(calls.close,4);
});

test('uses oriented decoded dimensions, paints transparency white, and releases bitmap memory', async t => {
  const { calls, bitmap, canvas, context } = browser(t,{width:1200,height:4000});
  await preparePhoto(photo());
  assert.deepEqual(calls.decode[0].settings,{imageOrientation:'from-image'});
  assert.deepEqual(calls.fill[0],{style:'#ffffff',args:[0,0,480,1600]});
  assert.deepEqual(calls.draw[0],[bitmap,0,0,480,1600]);
  assert.equal(context.imageSmoothingQuality,'high');
  assert.equal(calls.encode[0].type,'image/jpeg');
  assert.equal(calls.close,1);
  assert.equal(canvas.width,1);
});

test('rejects oversized raster headers before decoding and checks decoder dimensions again', async t => {
  const { calls } = browser(t,{width:9000,height:9000});
  await rejectsCode(preparePhoto(png(9000,9000)),'PHOTO_DIMENSIONS');
  assert.equal(calls.decode.length,0);
  await rejectsCode(preparePhoto(photo()),'PHOTO_DIMENSIONS');
  assert.equal(calls.close,1);
  assert.equal(calls.draw.length,0);
});

test('reduces JPEG quality before reducing dimensions to meet the exact one-MiB cap', async t => {
  const { calls } = browser(t,{outputSize:n=>n<3 ? PHOTO_LIMITS.maxOutputBytes+1 : PHOTO_LIMITS.maxOutputBytes});
  const output = await preparePhoto(photo());
  assert.equal(output.size,PHOTO_LIMITS.maxOutputBytes);
  assert.deepEqual(calls.encode.map(item=>item.quality),[0.88,0.72,0.56]);
  assert.equal(calls.draw.length,1);
});

test('shrinks hard-to-compress images further and never returns an oversized output', async t => {
  const { calls } = browser(t,{outputSize:n=>n<=3 ? PHOTO_LIMITS.maxOutputBytes+1 : 400_000});
  const output = await preparePhoto(photo());
  assert.equal(output.size,400_000);
  assert.deepEqual(calls.draw.map(args=>args.slice(3)),[[1600,1200],[1280,960]]);
});

test('fails clearly if no bounded encoding can fit rather than returning oversized bytes', async t => {
  const { calls, canvas } = browser(t,{outputSize:PHOTO_LIMITS.maxOutputBytes+1});
  await rejectsCode(preparePhoto(photo()),'OUTPUT_TOO_LARGE');
  assert.equal(calls.encode.length,12);
  assert.equal(calls.close,1);
  assert.equal(canvas.width,1);
});

test('handles null encodings, incorrect output formats, missing canvas, and drawing failures', async t => {
  for (const options of [{nullBlob:true},{outputType:'image/png'},{encodeError:true},{drawError:true},{noContext:true}]) {
    await t.test(JSON.stringify(options),async sub=>{
      const { calls }=browser(sub,options);
      await rejectsCode(preparePhoto(photo()),options.noContext?'PHOTO_UNAVAILABLE':'PHOTO_ENCODE');
      assert.equal(calls.close,1);
    });
  }
});

test('HEIC decoding can succeed, and unsupported browsers get an export-as-JPEG instruction', async t => {
  await t.test('supported',async sub=>{
    browser(sub);
    assert.equal((await preparePhoto(heic())).type,'image/jpeg');
  });
  await t.test('unsupported',async sub=>{
    browser(sub,{decodeError:true});
    await assert.rejects(preparePhoto(heic()),error=>error.code==='HEIC_UNSUPPORTED' && /JPEG/.test(error.message));
  });
});

test('image element fallback revokes its object URL on successful decode', async t => {
  const { calls }=browser(t,{decodeError:true});
  install(t,'URL',{createObjectURL(){calls.created.push('blob:test');return 'blob:test';},revokeObjectURL(url){calls.revoked.push(url);}});
  install(t,'Image',class {
    naturalWidth=1200;naturalHeight=1600;
    set src(value){if(value)queueMicrotask(()=>this.onload?.());}
  });
  const output=await preparePhoto(heic());
  assert.equal(output.type,'image/jpeg');
  assert.deepEqual(calls.revoked,['blob:test']);
  assert.deepEqual(calls.draw[0].slice(3),[1200,1600]);
});

test('failed fallback decoding cleans up its URL and gives an actionable error', async t => {
  const { calls }=browser(t,{decodeError:true});
  install(t,'URL',{createObjectURL(){return 'blob:bad';},revokeObjectURL(url){calls.revoked.push(url);}});
  install(t,'Image',class {set src(value){if(value)queueMicrotask(()=>this.onerror?.());}});
  await rejectsCode(preparePhoto(photo()),'PHOTO_DECODE');
  assert.deepEqual(calls.revoked,['blob:bad']);
});
