import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
test('catalog page is explicitly configured-owner TEST-only and never a production tab',()=>{
 const page=readFileSync('app/admin/catalog-import/page.tsx','utf8'),layout=readFileSync('app/admin/layout.tsx','utf8'),tabs=readFileSync('components/planner/admin-tabs.tsx','utf8');
 assert.match(page,/requireOwner/);assert.match(page,/getOwnerEmail/);assert.match(page,/LENTARO_BILLING_MODE/);assert.match(page,/LENTARO_PUBLICATION_MODE/);assert.match(page,/PLANLY_PUBLIC_ORIGIN/);assert.match(page,/notFound/);
 assert.match(layout,/showCatalogImport/);assert.match(tabs,/showCatalogImport/);assert.match(tabs,/\/admin\/catalog-import/);
});
test('catalog browser UI separates preview and confirm, locks owner tab, and stops on unmount without deleting journal',()=>{
 const ui=readFileSync('components/planner/admin-catalog-import.tsx','utf8');
 assert.match(ui,/loadBrowserCatalog/);assert.match(ui,/reviewCatalog/);assert.match(ui,/applyCatalog/);assert.match(ui,/expectedSHA\.trim\(\)\.toLowerCase\(\)!==pkg\.manifestSHA/);assert.match(ui,/navigator\.locks\.request/);assert.match(ui,/ifAvailable:\s*true/);assert.match(ui,/localStorage/);
 assert.match(ui,/Проверить пакет/);assert.match(ui,/Начать импорт/);assert.match(ui,/Остановить после текущего действия/);assert.match(ui,/webkitdirectory/);assert.match(ui,/mounted\.current\s*=\s*false/);
 assert.doesNotMatch(ui,/document\.cookie|sessionStorage\.clear|localStorage\.clear|\/api\/posts|\/api\/shared-library\/copy/);
});
