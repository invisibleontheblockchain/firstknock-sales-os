import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';

const readSource = (relativePath) => fs.readFileSync(path.resolve(relativePath), 'utf8');
const sheet = readSource('src/components/rep/PropertyDetailSheet.jsx');

// Field report (Flotilla, Dec 2026): on a canvasser's iPhone the house sheet
// showed the outcome buttons from the second row down. The Set button was above
// the top of the list and could not be scrolled to.
//
// The sheet was sized from the screen (max-h-[86vh], anchored 5rem above the
// bottom of the viewport) but shown in the page area, which is shorter by the
// app header and the bottom navigation. On a house with a note and history the
// sheet was 714pt tall in 605pt of room: the extra 109pt went up underneath the
// app header, taking the "Log outcome" label and the Set button with it, and
// because the sheet believed everything fitted there was nothing to scroll.
const frame = sheet.slice(sheet.indexOf('    return (\n        <div className="'), sheet.indexOf('{/* Quick Outcome */}'));
const classOf = (tag, from = 0) => {
  const start = frame.indexOf(tag, from);
  const match = frame.slice(start).match(/className="([^"]+)"/);
  return { classes: match[1].split(/\s+/), at: start };
};

test('the house sheet is sized from the page area it is shown in, never from the screen', () => {
  const overlay = classOf('<div');
  assert.ok(overlay.classes.includes('absolute') && overlay.classes.includes('inset-0'), overlay.classes.join(' '));
  assert.ok(!overlay.classes.includes('fixed'));
  assert.ok(overlay.classes.includes('justify-end'));

  const panel = classOf('<div', overlay.at + 1);
  // As tall as the page area at most, and allowed to be shorter than its contents.
  assert.ok(panel.classes.includes('max-h-[calc(100%-0.5rem)]'), panel.classes.join(' '));
  assert.ok(panel.classes.includes('min-h-0') && panel.classes.includes('flex') && panel.classes.includes('flex-col'));

  // Nothing in the frame measures itself against the screen.
  assert.doesNotMatch(frame, /\b\d+(?:d|s|l)?vh\b/);
  assert.doesNotMatch(frame, /className="[^"]*\bfixed\b/);
});

test('the sheet header stays put and everything under it scrolls, outcome buttons first', () => {
  const header = classOf('<header');
  assert.ok(header.classes.includes('shrink-0'), header.classes.join(' '));
  // A sticky header pinned itself over the top of the buttons when the sheet overflowed.
  assert.ok(!header.classes.includes('sticky'));

  const body = classOf('<div', frame.indexOf('</header>'));
  for (const name of ['min-h-0', 'flex-1', 'overflow-y-auto']) assert.ok(body.classes.includes(name), `${name} in ${body.classes.join(' ')}`);

  // The outcome grid is the first thing in the scrolling part, so the sheet opens on it.
  const scrolling = sheet.slice(sheet.indexOf('</header>'));
  const order = ['overflow-y-auto', '{/* Quick Outcome */}', 'STATUS_OPTIONS.map', '{/* Add Details */}', 'RemoveRouteStopButton', '{/* Navigate */}'].map((mark) => scrolling.indexOf(mark));
  assert.ok(order.every((position) => position >= 0), JSON.stringify(order));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
});

test('the rep page shows the sheet inside its full-height page box', () => {
  // "absolute inset-0" fills the nearest positioned ancestor, so that ancestor
  // has to be the page box itself and not, say, the stop list.
  const source = ts.createSourceFile('RepHome.jsx', readSource('src/pages/RepHome.jsx'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JSX);
  const classesOf = (element) => {
    const opening = element.openingElement || element;
    const attribute = opening.attributes.properties.find((property) => property.name?.getText() === 'className');
    return attribute?.initializer && ts.isStringLiteral(attribute.initializer) ? attribute.initializer.text.split(/\s+/) : [];
  };
  let ancestors = null;
  const visit = (node, chain) => {
    if (ts.isJsxSelfClosingElement(node) && node.tagName.getText() === 'PropertyDetailSheet') ancestors = chain;
    const next = ts.isJsxElement(node) ? [node, ...chain] : chain;
    ts.forEachChild(node, (child) => visit(child, next));
  };
  visit(source, []);
  assert.ok(ancestors, 'RepHome renders PropertyDetailSheet');

  const positioned = ancestors.map(classesOf).find((classes) => ['relative', 'absolute', 'fixed', 'sticky'].some((name) => classes.includes(name)));
  assert.ok(positioned, 'the sheet has a positioned ancestor on the page');
  assert.ok(positioned.includes('relative') && positioned.includes('h-full'), positioned.join(' '));
  // Nothing between the sheet and the page box can clip or scroll it away.
  const between = ancestors.slice(0, ancestors.map(classesOf).indexOf(positioned)).map(classesOf).flat();
  assert.deepEqual(between.filter((name) => /^overflow-/.test(name)), []);
});
