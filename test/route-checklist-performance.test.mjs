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

test('RouteChecklist filter bar shows chevrons, keeps Row 1 single-line on desktop, hides redundant sold select, and moves scope toggles to Row 2', () => {
    const source = read('src/components/routes/RouteChecklist.jsx');

    // Row 1 uses sm:flex-nowrap so START stays on the right instead of wrapping to an orphan row
    assert.match(source, /sm:flex sm:flex-nowrap sm:items-center/);
    // All Time, desktop All Decisions, and Upload Age selects render inside relative wrappers with ChevronDown
    const selectChevronWrappers = source.match(/<ChevronDown className="pointer-events-none absolute right-2 top-1\/2/g) || [];
    assert.equal(selectChevronWrappers.length, 3);
    assert.match(source, /aria-label="Filter by sale recency"/);
    assert.match(source, /aria-label="Filter by decision"/);
    // Desktop decision select hides on the sold tab
    assert.match(source, /\{filter !== 'sold' && \(\s*<div className="relative hidden min-w-0 sm:block sm:shrink-0">/);
    // Desktop RouteScopeToggles live on a dedicated Row 2
    assert.match(
        source,
        /<div className="hidden items-center sm:flex">\s*<RouteScopeToggles \{\.\.\.scopeToggleProps\} className="flex w-full flex-wrap items-center" \/>\s*<\/div>/
    );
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
