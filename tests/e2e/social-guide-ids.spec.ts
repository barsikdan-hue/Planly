import {test,expect} from '@playwright/test';

test('connection help covers all three IDs without leaving the guide',async({page})=>{
  await page.goto('/help/social-networks');
  await page.locator('a[href="#telegram"]').first().click();
  await page.getByRole('link',{name:'Как узнать ID закрытого чата'}).click();
  await page.getByText('Где взять ID закрытого чата',{exact:true}).click();
  await page.getByLabel('Ссылка на сообщение Telegram').fill('https://t.me/c/42/7');
  await expect(page.locator('#private-telegram-result')).toContainText('-1000000000042');
  await page.getByLabel('Ссылка на сообщение Telegram').fill('https://t.me/+invite');
  await expect(page.locator('#private-telegram-result')).toContainText('Подходит ссылка');
  await expect(page.locator('#max')).toContainText('В групповом чате');
  await expect(page.locator('#max')).toContainText('администратору Lentaro');
  await expect(page.locator('#vk')).toContainText('wall-123456_78');
  for(const item of await page.locator('details').all()){
    if(!await item.evaluate(el=>el.hasAttribute('open')))await item.locator('summary').click();
    await expect(item.locator('p').first()).toBeVisible();
  }
  await expect(page.locator('footer a').first()).toHaveAttribute('href','/#connections');
});
