import Image from 'next/image';
import Link from 'next/link';

const examples = [
  ['ПН', '10:00', 'Как подготовить квартиру к показу', 'Telegram', '#147cb5'],
  ['СР', '12:30', 'Что спросить у застройщика', 'ВКонтакте', '#2259cd'],
  ['ПТ', '10:00', 'Обзор района у моря', 'MAX', '#7744c6'],
] as const;

export default function PublicHome() {
  const support = process.env.LENTARO_PUBLIC_SUPPORT_EMAIL?.trim();
  const contact = support && /^[\w.+-]+@[\w.-]+\.[a-z]{2,}$/i.test(support) ? support : null;
  return (
    <main className="min-h-screen bg-[#f5f8ff] text-[#122044]">
      <div className="mx-auto max-w-6xl px-5 sm:px-10">
        <header className="flex items-center justify-between border-b border-blue-100 py-6">
          <div className="flex items-center gap-2 text-2xl font-bold tracking-tight">
            <Image src="/favicon.svg" width={34} height={34} alt="" />Lentaro
          </div>
          <Link className="rounded-xl border border-blue-200 bg-white px-5 py-2.5 font-semibold text-blue-800" href="/login">Войти</Link>
        </header>
        <section className="grid items-center gap-10 py-12 lg:grid-cols-2 lg:gap-16 lg:py-20">
          <div>
            <p className="font-semibold text-blue-700">Для агентов по недвижимости</p>
            <h1 className="mt-4 text-4xl leading-[1.08] font-bold tracking-tight sm:text-6xl">Посты на неделю в одном календаре</h1>
            <p className="my-7 max-w-md text-lg leading-relaxed text-slate-600">Выберите готовый материал или добавьте свой. Проверьте текст и фото, отметьте соцсети и назначьте время публикации.</p>
            <a href="#pilot" className="inline-block rounded-xl bg-blue-700 px-6 py-3.5 font-semibold text-white hover:bg-blue-800">Условия пилота ↓</a>
          </div>
          <figure className="rounded-3xl bg-gradient-to-br from-blue-200 to-indigo-100 p-3 sm:p-6">
            <div className="rounded-2xl bg-white p-5 shadow-lg shadow-blue-900/10 sm:p-7">
              <figcaption className="mb-3 text-xl font-bold">Пример контент-плана</figcaption>
              {examples.map(([day, time, title, network, color]) => (
                <div key={day} className="flex items-center gap-4 border-t border-slate-100 py-4">
                  <div className="w-14 shrink-0 rounded-xl bg-slate-50 py-2 text-center text-sm font-medium">{day}<br />{time}</div>
                  <div><p className="font-semibold">{title}</p><p className="mt-1 text-sm font-medium" style={{ color }}>{network}</p></div>
                </div>
              ))}
              <p className="text-sm text-slate-600">Время московское · UTC+3</p>
            </div>
          </figure>
        </section>
        <section id="pilot" className="grid gap-5 rounded-3xl bg-[#122044] p-7 text-white sm:grid-cols-2 sm:p-10">
          <div><h2 className="font-medium text-blue-200">Тестовый тариф</h2>
            <p className="mt-2 text-3xl font-bold">1 000 ₽ за 30 дней</p></div>
          <div className="leading-relaxed">Продление вручную, без автосписаний. При досрочном продлении 30 дней добавляются к оставшемуся сроку.
            <p className="mt-2 text-blue-200">Продажи пока закрыты. Цена для запуска уточняется.</p></div>
        </section>
        <footer className="flex flex-wrap justify-between gap-4 py-8 text-sm text-slate-600">
          <span>Lentaro · Telegram, MAX и ВКонтакте</span>
          {contact && <a className="break-all text-blue-700 underline" href={'mailto:' + contact}>Поддержка · {contact}</a>}
        </footer>
      </div>
    </main>
  );
}
