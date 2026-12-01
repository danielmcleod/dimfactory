// Easy's written-in card ideas: what a card shows only when its ideas could not be written (no Claude or Codex
// signed in, offline, or the call failed). Ideas are written by a model in the background (core/easy/ideas.ts); these
// keep the cards usable without one. Each one is something Easy can make in one go: the thing to make, who it is for
// and the main things it does, in one sentence that reads as its card's kind (tests/unit/easy/fallback-ideas.test.ts).
import type { EasyIdeaCard } from '@shared/easy.ts'

export const FALLBACK_IDEAS: Readonly<Record<EasyIdeaCard, readonly string[]>> = {
  app: [
    'A tip splitter my friends can open on their phones: enter the bill, the tip and how many people, and see what each person pays.',
    'A habit tracker for my daily routine: tick off habits like drinking water or reading, see my streak for each one, and choose which habits to follow.',
    'A plant watering planner for our house plants: add each plant with how often it needs water, see which ones are due today, and mark them as watered.',
    'A recipe converter for home cooks: type in a recipe and how many servings it makes, pick a new number of servings, and see every amount worked out again.',
    'A study timer for students: set a work time and a break time, hear a soft sound when each one ends, and see how many sessions were finished today.',
    'A shared shopping list app for our family: add items, tick them off in the shop, and sort them by aisle like fruit, dairy and bakery.',
    'A savings goal tracker for teenagers: set a goal like new headphones, add money as it is saved, and watch a progress bar fill up.',
  ],
  website: [
    'A landing page for my bakery with our opening hours, a few photos of our cakes and a sign-up form for our newsletter.',
    'A portfolio for my wedding photography: a gallery of my best photos, a page about me, my prices, and a contact form for booking a date.',
    'A website for our local running club: when and where we meet each week, photos from past races, and a form for new members to join.',
    'A landing page for my dog walking business: what I offer and my prices, reviews from happy owners, and a form to ask for a first walk.',
    'A website for my band: our upcoming shows with dates and places, a short story of how we started, photos, and a sign-up form for fans.',
    'A homepage for a small plumbing company: the services we offer, the areas we cover, an emergency phone number at the top, and a form to ask for a quote.',
    'A website for our community garden: how to rent a plot, the dates of our work days, tips for each season, and a contact form.',
  ],
  document: [
    'A help guide for the customers of my knitting shop: how to order, how shipping works and how to care for the yarn.',
    'A handbook for new staff at my restaurant: our opening hours and rules, how to take orders and payments, food safety basics, and who to call when something goes wrong.',
    'A user guide for the members of our tool library: how to borrow and return a tool, how long a loan lasts, and what to do if something breaks.',
    'A FAQ for guests at my holiday cottage: how to check in, how the wifi and heating work, the house rules, and the best places to eat nearby.',
    'A tutorial for beginners who want to bake bread: the tools to have, a simple first loaf explained in plain words, and fixes for common problems.',
    'A handbook for volunteers at our animal shelter: how shifts work, how to walk and feed the dogs safely, and who to ask for help.',
  ],
  data: [
    'A report from my shop sales spreadsheet for me and my business partner: the monthly totals, the trend over the year and the best-selling products.',
    "A data report for our running club from a spreadsheet of race times: each runner's best time, how times improved over the season, and the fastest runner in each race.",
    'A report from my household spending spreadsheet: how much goes on food, bills and fun each month, which months cost the most, and where I could save.',
    'A data report for our school library from a spreadsheet of loans: the most borrowed books, the busiest months, and loans for each class.',
    'A report from a CSV of my electricity meter readings: how much I use each month, the difference between summer and winter, and the cost at my price per unit.',
    'A data report for a small charity from a spreadsheet of donations: the total raised each month, the biggest donors, and how this year is going against last year.',
  ],
  research: [
    'A research memo comparing three ways to take bookings for a small yoga studio, with a recommendation.',
    'A research memo for a family of four comparing three electric cars: range, charging at home, running costs, and which one to pick.',
    'A decision memo for our small office on backing up our files: the pros and cons of cloud backup, an external drive, or both, with a recommendation.',
    'A research memo for first-time beekeepers comparing three kinds of beehive: the cost, how much work each one takes, and which suits a small garden.',
    'A research memo for a busy office manager comparing three ways for a small team to share one calendar: price, how easy each is, and a clear recommendation.',
    'A research memo for a parent comparing beginner coding courses for a ten year old: price, what they teach, how fun they are, and which one to start with.',
  ],
  checklist: [
    'A step by step checklist for opening my cafe each morning, from unlocking the door to serving the first coffee.',
    'A packing list for our family camping weekend: what to bring for sleeping, cooking and rainy weather, grouped so we can tick things off as they go in the car.',
    'A step by step checklist for moving house, for me and my partner: what to do eight weeks, four weeks and one week before, and on moving day.',
    'A chore chart for our three kids: daily and weekly jobs for each child, shared out fairly by age, with a box to tick when each job is done.',
    'A checklist for closing my hair salon at night, for whoever works the last shift: cleaning the stations, cashing up, switching off the equipment and locking up.',
    'A checklist for new parents bringing a baby home: what to have ready in the house, what goes in the hospital bag, and the appointments in the first week.',
  ],
  game: [
    "A snake game I can play on my phone or laptop: eat apples to grow, don't hit the walls, and remember my best score.",
    'A hangman game for my spelling class: type in the words for the week, guess letters before the drawing is finished, and keep a score for each round.',
    'A trivia quiz about space for my kids: ten questions with four answers each, a fun fact after every answer, and a final score out of ten.',
    'A platformer game for my nephew: a little robot runs and jumps across three short levels, collects coins and dodges moving spikes.',
    'A text adventure for my friends to play at a party: explore a spooky old house room by room, find three keys and escape before midnight.',
    'A tic tac toe game for two players on one screen, with a simple computer opponent for playing alone and a running score for each side.',
    'An arcade game I can play with the arrow keys: steer a little ship, dodge the falling rocks, and go faster with every level.',
  ],
  'game-photos': [
    'A birthday memory game with our family photos: turn over two cards at a time and find the matching pairs.',
    'A sliding puzzle game with my holiday photos for my friends: each photo is cut into tiles and shuffled, and they slide the tiles back into place against the clock.',
    'A jigsaw puzzle game with photos of our dog for the grandchildren: pick a photo, choose 9 or 16 pieces, and drag the pieces into place.',
    'A matching pairs game for my grandma with photos of the grandchildren: big cards that are easy to tap, and a cheer each time she finds a pair.',
    'A wedding trivia game with photos of the couple through the years: guests see each photo, guess the year it was taken, and the closest guess wins the round.',
    'A team quiz game with baby photos of my colleagues: show a baby photo, everyone picks who it is, and the scores show at the end.',
  ],
}

/** One written-in idea for each card, chosen with `random` (0 up to 1): a different set on each visit. */
export function pickFallbackIdeas(random: () => number = Math.random): Record<EasyIdeaCard, string> {
  const pick = (list: readonly string[]): string =>
    list[Math.min(list.length - 1, Math.max(0, Math.floor(random() * list.length)))] ?? ''
  return {
    app: pick(FALLBACK_IDEAS.app),
    website: pick(FALLBACK_IDEAS.website),
    document: pick(FALLBACK_IDEAS.document),
    data: pick(FALLBACK_IDEAS.data),
    research: pick(FALLBACK_IDEAS.research),
    checklist: pick(FALLBACK_IDEAS.checklist),
    game: pick(FALLBACK_IDEAS.game),
    'game-photos': pick(FALLBACK_IDEAS['game-photos']),
  }
}
