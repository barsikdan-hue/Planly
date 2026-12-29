import { test, expect } from './fixtures';

for (const billing of [false, true]) {
  test(`pilot guide links to the calendar and respects billing visibility (${billing})`, async ({ page }) => {
    await page.goto((billing ? '/pilot-billing' : '/') + '#settings');
    const guide = page.locator('details.pilot-guide');
    const toggle = guide.locator('summary');
    await expect(toggle).toHaveText('Как подготовить первую публикацию');
    await expect(guide.getByRole('link')).toHaveCount(0);
    await toggle.press('Enter');
    await expect(guide.getByRole('link', { name: 'Соцсети' })).toHaveAttribute('href', '#connections');
    await expect(guide.getByRole('link', { name: 'Готовые посты' })).toHaveAttribute('href', '#feed');
    await expect(guide.getByRole('link', { name: 'Подписка' })).toHaveCount(billing ? 1 : 0);
    if (billing) await expect(guide.getByRole('link', { name: 'Подписка' })).toHaveAttribute('href', '/billing');
    await expect(guide.getByRole('link',{name:'Мои материалы'})).toHaveAttribute('href','#content');
    await expect(guide).toContainText('Сними выбор с Telegram');
    await expect(guide).toContainText('JPEG/PNG, не видео');
    await expect(guide).toContainText('не отправляй пост повторно');
    await expect(guide).toContainText('Не передавай пароль');
    expect(await guide.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await guide.getByRole('link', { name: 'Календарь' }).click();
    await expect(page.getByRole('heading', { name: 'Календарь', exact: true })).toBeVisible();
  });
}
