import { test } from 'node:test';
import assert from 'node:assert/strict';
import {readingOrder, framedLabels, placement, turnClockwise, initialCrop} from '../assets/js/geometry.mjs';

const W = 830, H = 1170;
function sheet(boxes, footerY) {
  const ink = new Uint8Array(W * H);
  const line = (x, y, w) => ink.fill(1, W*y+x, W*y+x+w);
  for (const [x,y,w,h] of boxes) {
    for (let row = y; row < y+h; row++) {
      line(x,row,1);
      line(x+w-1,row,1);
      if (row === y || row === y+h-1) line(x,row,w);
      if (row % 23 === 0) line(x+18,row,Math.floor(w*0.4));
    }
  }
  if (footerY) for (let y=footerY;y<footerY+9;y++) line(40,y,260);
  return framedLabels(ink,W,H,100);
}

test('a nearby receipt does not change a single 4x6 frame', () => {
  const box = [[350,490,400,600]];
  const r = sheet(box,1100);
  assert.equal(r.extra,true);
  assert.equal(r.multi,false);
  assert.equal(r.w,sheet(box).w);
  assert.ok(r.x*W > 340 && r.x*W < 350 && (r.y+r.h)*H < 1100);
});
test('two-up and four-up sheets need review', () => {
  const boxes = [[20,20,360,540],[430,20,360,540],[20,600,360,540],[430,600,360,540]];
  assert.equal(sheet(boxes.slice(0,2)).multi,true);
  assert.equal(sheet(boxes).multi,true);
});
test('blank, small or unframed documents use the fallback detector', () => {
  assert.equal(sheet([]),null);
  assert.equal(sheet([[310,150,120,180]],700),null);
  assert.equal(sheet([],100),null);
});
test('a clockwise turn preserves the selection, including after four turns', () => {
  const r = {x:0.125,y:0.25,w:0.5,h:0.625};
  assert.deepEqual(turnClockwise(r),{x:0.125,y:0.125,w:0.625,h:0.5});
  let p=r;
  for (let i=0;i<4;i++) p=turnClockwise(p);
  assert.deepEqual(p,r);
});
test('fit without stretching and translate the selected area to the right origin', () => {
  const fit = placement({width:600,height:800},{x:0.25,y:0.125,w:0.5,h:0.5},1200,1800);
  assert.equal(fit.scale,4);
  assert.deepEqual(fit.transform,[1,0,0,1,-600,-300]);
  assert.deepEqual([fit.left,fit.top,fit.width,fit.height],[0,100,1200,1600]);
});

test('a sideways label fills portrait stock and the first manual turn restores its original crop', () => {
  const view = {width: 842, height: 595};
  const rect = {x: 0.25, y: 0.125, w: 0.5, h: 0.375};
  const fit = initialCrop(view, rect, 90);
  assert.equal(fit.rot, 0);
  assert.deepEqual(turnClockwise(fit.rect), rect);
  assert.equal(initialCrop(view, {...rect, multi:true}, 90).rot, 90);
  assert.equal(initialCrop(view, {...rect, blank:true}, 90).rot, 90);
  assert.equal(initialCrop(view, {...rect, w:0.125}, 90).rot, 90);
});

test('two labels sharing a border still require review in both orientations', () => {
  for (const boxes of [
    [[20,20,360,540],[380,20,360,540]],
    [[20,20,360,540],[20,559,360,540]],
    [[20,20,540,360],[20,380,540,360]],
    [[20,20,240,360],[260,20,240,360]]
  ]) assert.equal(sheet(boxes)?.multi,true);
  // A single landscape frame without a divider remains one label.
  assert.equal(sheet([[20,20,600,400]]).multi,false);
});

test('split frames follow rows despite small offsets and retain distinct bounds', () => {
  const boxes = [[20,24,360,540],[430,20,360,540],[20,600,360,540],[430,600,360,540]];
  const r = sheet(boxes);
  assert.deepEqual(r.parts, boxes.map(([x,y,w,h]) => ({x:x/W,y:y/H,w:w/W,h:h/H})));
  const rotated = r.parts.map(turnClockwise);
  assert.deepEqual(readingOrder(rotated), [rotated[2],rotated[0],rotated[3],rotated[1]]);
  assert.equal(sheet(boxes.slice(0,1)).parts.length,0);
  assert.equal(sheet([[20,20,360,540],[380,20,360,540]]).parts.length,2);
});
