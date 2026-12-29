'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

const sections = [
  { href: '/admin', label: 'Обзор' },
  { href: '/admin/users', label: 'Агенты' },
  { href: '/admin/invitations', label: 'Приглашения' },
  { href: '/admin/payments', label: 'Платежи' },
  { href: '/admin/analytics', label: 'Аналитика' },
  { href: '/admin/publications', label: 'Публикации' },
  { href: '/admin/subscriptions', label: 'Промокоды и доступ' },
  { href: '/admin/notifications', label: 'Уведомления' },
  { href: '/admin/system', label: 'Система' },
  { href: '/admin/audit', label: 'Журнал' },
  { href: '/admin/help', label: 'Помощь агентам' },
];

export function AdminTabs({showCatalogImport=false}:{showCatalogImport?:boolean}) {
  const path = usePathname();
  return <nav className="admin-tabs" aria-label="Разделы администратора">
    <Link href="/" className="admin-tabs-home">← В Lentaro</Link>
    {[...sections,...(showCatalogImport?[{href:'/admin/catalog-import',label:'Импорт каталога'}]:[])].map(({ href, label }) => (
      <Link key={href} href={href} aria-current={path === href || (href !== '/admin' && path.startsWith(href + '/')) ? 'page' : undefined}>
        {label}
      </Link>
    ))}
  </nav>;
}
