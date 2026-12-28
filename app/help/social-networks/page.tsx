/// <reference types="next/image-types/global" />

import type { Metadata } from 'next';
import Image from 'next/image';
import Link from 'next/link';
import { ArrowLeft, ArrowUp, CheckCircle2 } from 'lucide-react';
import telegram from '@/public/social-guide/input.png';
import max from '@/public/social-guide/max.png';
import proof from '@/public/social-guide/proof.png';
import finish from '@/public/social-guide/finish.png';
import enabled from '@/public/social-guide/enabled.png';
import styles from './guide.module.css';
import PrivateChatId from './private-chat-id';
import PublicSupportLink from '../../public-support-link';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Как подключить соцсети — Lentaro',
  description: 'Пошаговая инструкция для Telegram, MAX и VK с примерами экранов Lentaro.',
};

export default function SocialGuide() {
  return (
    <main className={styles.guide} id="top">
      <header>
        <span><Image src="/favicon.svg" alt="" width={32} height={32} />Lentaro</span>
        <Link href="/#connections" prefetch={false}><ArrowLeft size={17} />В соцсети</Link>
      </header>
      <h1>Как подключить соцсети</h1>
      <p>Выбери площадку. Если кабинет уже открыт в другой вкладке, выполняй шаги там. На иллюстрациях показан учебный канал.</p>
      <nav aria-label="Разделы инструкции">
        <a href="#telegram">Telegram</a><a href="#max">MAX</a><a href="#vk">VK</a>
        <a href="#help">Если не получается</a>
      </nav>

      <section id="telegram">
        <div>
          <h2>Telegram</h2>
          <ol>
            <li>Открой настройки группы или канала в Telegram. В разделе «Администраторы» выбери «Добавить администратора».</li>
            <li>Найди бота <strong>@danil_sochi_realty_bot</strong> и назначь его администратором. Для группы Lentaro проверяет, что вы оба администраторы или владельцы. В канале разреши ему публиковать сообщения. У тебя тоже должны быть права владельца или администратора с правом публикации.</li>
            <li>В Lentaro открой «Соцсети» и введи адрес группы или канала в карточке Telegram.</li>
          </ol>
          <aside>Для публичной группы подходят <b>@demo_group</b>, <b>demo_group</b> и <b>https://t.me/demo_group</b>. Подставь своё имя группы. Для закрытой группы без публичного имени нужен отрицательный ID чата. <a href="#private-id">Как узнать ID закрытого чата</a></aside>
          <a href="#help">Где взять ID закрытого чата?</a>
          <a href="#confirm">Перейти к подтверждению ↓</a>
        </div>
        <Image src={telegram} unoptimized alt="В карточке Telegram введено @demo_group. Под полем находится кнопка подтверждения через Mini App." />
      </section>

      <section id="max">
        <div>
          <h2>MAX</h2>
          <ol>
            <li>Открой управление группой или каналом в MAX. Добавь бота Lentaro <strong>se14310498_bot</strong> в администраторы.</li>
            <li><strong>В групповом чате</strong> сообщение отправляет бот. Участники могут видеть его имя. Тебе нужны права владельца или администратора группы.</li>
            <li><strong>В канале</strong> бот публикует посты. Проверь право на публикацию у себя и у бота.</li>
            <li>Попроси администратора вашей интеграции MAX сверить номер чата в событии добавления бота (bot_added). В «Соцсетях» в карточке MAX укажи числовой <b>chat_id</b> канала или группы вместе со знаком минус, если он есть. ID профиля и ссылки не подходят. Если номера нет или MAX его отклоняет, обратись к администратору Lentaro, который тебя пригласил. Укажи тип площадки и время добавления бота. Не присылай токены и коды.</li>
          </ol>
          <a href="#confirm">Перейти к подтверждению ↓</a>
        </div>
        <Image src={max} unoptimized alt="Пример ввода числового chat_id в карточке MAX. Используй ID своего чата." />
      </section>

      <section id="confirm" className={styles.confirm}>
        <h2>Подтверждение в Telegram и MAX</h2>
        <p>Нажми «Подтвердить через Mini App» на карточке выбранной сети. Запомни код рядом со словом Lentaro. Никому не пересылай код и ссылку подтверждения.</p>
        <div className={styles.pair}>
          <div>
            <h3>1. В мини-приложении</h3>
            <p>Сверь код, свой профиль и канал. Если всё верно, поставь галочку и нажми «Согласиться и продолжить в Lentaro».</p>
            <Image src={proof} unoptimized alt="Экран сверки пользователя и канала с отмеченным согласием." />
          </div>
          <div>
            <h3>2. В исходном браузере</h3>
            <p>Проверь данные ещё раз. Нажми «Подтвердить выключенное подключение», затем «Вернуться в Lentaro».</p>
            <Image src={finish} unoptimized alt="Экран окончательного подтверждения аккаунта Lentaro и выбранного канала." />
          </div>
        </div>
        <div className={styles.result}>
          <div>
            <h3><CheckCircle2 size={22} />3. Включи публикации</h3>
            <p>В «Соцсетях» проверь название канала. Включи «Использовать для публикаций». После обновления страницы статус «Включено» должен сохраниться. Само подключение ничего не публикует.</p>
          </div>
          <Image src={enabled} unoptimized alt="Зелёный статус «Включено» и синий переключатель публикаций." />
        </div>
      </section>

      <section id="vk" className={styles.text}>
        <h2>VK</h2>
        <p>Если карточка сообщает, что подключение пока недоступно, оно выключено для твоего аккаунта. Изменять номер сообщества или пароль не нужно.</p>
        <ol>
          <li>Когда кнопка доступна, проверь, что у тебя есть права редактора или администратора сообщества.</li>
          <li>Открой отдельную запись на стене нужного сообщества в браузере. Если в адресе есть <b>wall-123456_78</b>, возьми цифры между минусом и подчёркиванием. В этом примере ID сообщества — <b>123456</b>, а 78 — номер записи.</li>
          <li>В поле «Числовой ID сообщества VK» введи только положительное число. Если формат адреса другой или номер не принят, уточни ID у администратора сообщества. Не используй ID профиля. Нажми «Подключить через VK ID».</li>
          <li>Проверь аккаунт и разрешения на странице VK ID. После возврата в Lentaro сверь название сообщества и проверь переключатель публикаций.</li>
        </ol>
      </section>

      <section id="help" className={styles.text}>
        <h2>Если не получается</h2>
        <PrivateChatId />
        <details><summary>Telegram не принимает адрес</summary><p>Проверь написание имени. Нужен адрес группы или канала. Ссылки на отдельные сообщения, приглашения с «+» и адреса t.me.com не подходят.</p></details>
        <details><summary>Не удалось подтвердить права</summary><p>Проверь, что бот добавлен именно в выбранный чат и назначен администратором. Убедись, что мини-приложение открыто в том аккаунте, который управляет этим чатом.</p></details>
        <details><summary>Открылся другой браузер или истекло время</summary><p>Вернись в браузер, где выполнен вход в Lentaro. Начни подключение заново на том же устройстве. При несовпадении кода или канала не подтверждай действие.</p></details>
        <PublicSupportLink className="break-all" />
        <details><summary>Канал подтверждён, но выключен</summary><p>Так и должно быть после подтверждения. Отдельно включи публикации на карточке нужной сети. Если ошибка повторится, запиши сеть, шаг и время ошибки. Скрой личные данные и коды на снимке экрана.</p></details>
      </section>
      <footer><Link href="/#connections" prefetch={false}>Открыть «Соцсети»</Link><a href="#top">Наверх <ArrowUp size={16} /></a></footer>
    </main>
  );
}
