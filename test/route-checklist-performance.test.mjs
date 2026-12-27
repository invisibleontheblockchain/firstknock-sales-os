import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relPath) => fs.readFileSync(path.join(root, relPath), 'utf8');

test('RouteChecklist progressively windows walking stops instead of mounting 5,000+ DOM cards at once', () => {
    const source = read('src/components/routes/RouteChecklist.jsx');

    assert.match(source, /const INITIAL_VISIBLE_STOPS = 80;/);
    assert.match(source, /const \[visibleStopCount, setVisibleStopCount\] = useState\(INITIAL_VISIBLE_STOPS\);/);
    assert.match(source, /listedStops\.walking\.slice\(0, visibleStopCount\)/);
    assert.match(source, /new IntersectionObserver\(/);
    assert.match(source, /Show more stops \(\{visibleWalkingStops\.length\} of \{listedStops\.walking\.length\}\)/);
    assert.match(source, /if \(nextVisibleIdx >= visibleStopCount\)/);
});

test('RouteChecklist keys SavedRoute subscription on route?.id and skips no-op order updates', () => {
    const source = read('src/components/routes/RouteChecklist.jsx');

    assert.match(source, /base44\.entities\.SavedRoute\.subscribe\(/);
    assert.match(source, /if \(sameOrder && sameMeta\) return prev;/);
    assert.match(source, /return \(\) => \{ cancelled = true; unsubscribe\(\); \};\s*\}, \[route\?\.id\]\);/);
    assert.doesNotMatch(source, /return \(\) => \{ cancelled = true; unsubscribe\(\); \};\s*\}, \[route\]\);/);
});

test('RouteChecklist resets todoRouteTypes when changing funnel tabs', () => {
    const source = read('src/components/routes/RouteChecklist.jsx');

    assert.match(
        source,
        /useEffect\(\(\) => \{\s*setDecisionFilter\('all'\);\s*setTodoRouteTypes\(\[\.\.\.DEFAULT_TODO_ROUTE_FILTERS\]\);\s*\}, \[filter\]\);/
    );
});

test('RouteChecklist filter bar shows chevrons, keeps all desktop controls on one row, and hides redundant sold select', () => {
    const source = read('src/components/routes/RouteChecklist.jsx');
    const homeSource = read('src/pages/Home.jsx');

    // All desktop controls share one nowrap row with START pinned right
    assert.match(source, /sm:flex sm:flex-nowrap sm:items-center sm:gap-1\.5/);
    // All Time, desktop All Decisions, and Upload Age selects render inside relative wrappers with ChevronDown
    const selectChevronWrappers = source.match(/<ChevronDown className="pointer-events-none absolute right-1\.5 top-1\/2/g) || [];
    assert.equal(selectChevronWrappers.length, 3);
    assert.match(source, /aria-label="Filter by sale recency"/);
    assert.match(source, /aria-label="Filter by decision"/);
    // Desktop decision select hides on the sold tab
    assert.match(source, /\{filter !== 'sold' && \(\s*<div className="relative hidden min-w-0 sm:block sm:shrink-0">/);
    // Desktop RouteScopeToggles sit on the same single nowrap row (no second desktop row wrapper)
    assert.match(
        source,
        /<RouteScopeToggles \{\.\.\.scopeToggleProps\} className="hidden min-w-0 flex-nowrap sm:flex" \/>/
    );
    assert.doesNotMatch(source, /<div className="hidden items-center sm:flex">/);
    // START stays adjacent with uniform gap (no extra ml-auto gap)
    assert.doesNotMatch(source, /sm:order-none sm:ml-auto/);
    // Drawer is sized cleanly to fit all 5 desktop controls on one line without dead space
    assert.match(homeSource, /max-w-\[34\.5rem\]/);
});

test('RepHome progressively windows walking stops for large routes', () => {
    const source = read('src/pages/RepHome.jsx');

    assert.match(source, /const INITIAL_VISIBLE_STOPS = 80;/);
    assert.match(source, /const \[visibleStopCount, setVisibleStopCount\] = useState\(INITIAL_VISIBLE_STOPS\);/);
    assert.match(source, /listedStops\.walking\.slice\(0, visibleStopCount\)/);
    assert.match(source, /visibleWalkingStops\.map\(/);
    assert.doesNotMatch(source, /listedStops\.walking\.map\(/);
    assert.match(source, /new IntersectionObserver\(/);
    assert.match(source, /Show more stops \(\{visibleWalkingStops\.length\} of \{listedStops\.walking\.length\}\)/);
    assert.match(source, /if \(nextVisibleIdx >= visibleStopCount\)/);
});

test('Home filteredActiveRoute checks alternate sold-date fields and renders a checklist loading shell', () => {
    const source = read('src/pages/Home.jsx');

    assert.match(
        source,
        /p\.sold_date \|\| p\.soldDate \|\| p\.lastSoldDate \|\| p\.last_sold_date \|\| p\.saleDate \|\| p\.sale_date/
    );
    assert.match(source, /Loading stops\.\.\./);
    assert.match(source, /import \{ Loader2, X \} from 'lucide-react';/);
});

test('NewBuildBadge sits on the title or badge row instead of wrapping the metadata pill row', () => {
    const checklist = read('src/components/routes/RouteChecklist.jsx');
    const card = read('src/components/rep/PropertyCard.jsx');

    assert.match(checklist, /\{formatRunRouteAge\(ageLabel\)\}\s*<\/span>\s*\)\}\s*\{isNewBuild && <NewBuildBadge className="shrink-0 text-\[9px\]" \/>\}/);
    assert.match(checklist, /\{\(ownerName \|\| valueLabel \|\| sqftLabel \|\| yearBuilt\) && \(/);
    assert.doesNotMatch(checklist, /ownerName \|\| valueLabel \|\| sqftLabel \|\| yearBuilt \|\| isNewBuild/);

    assert.match(card, /\{formatRunRouteAge\(age\)\}\s*<\/span>\s*\}\s*\{isNewBuild && <NewBuildBadge className="shrink-0 text-\[9px\] tracking-wide" \/>\}/);
    assert.match(card, /\{\(ownerName \|\| valueLabel \|\| sqftLabel \|\| yearBuilt\) &&/);
    assert.doesNotMatch(card, /ownerName \|\| valueLabel \|\| sqftLabel \|\| yearBuilt \|\| isNewBuild/);
});
