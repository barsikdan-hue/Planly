export async function openLibraryTools(page: import('@playwright/test').Page) {
  const tools = page.locator('.library-tools');
  await tools.waitFor();
  if (await tools.getAttribute('open') === null) await tools.locator('summary').click();
}
