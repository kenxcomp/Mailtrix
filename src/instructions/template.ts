/** What a new home gets. Everything is a comment or a heading, so no question to a model changes before the user writes something. */
export const INSTRUCTIONS_TEMPLATE = `# Instructions for Mailtrix

<!--
Write here, in your own words, how Mailtrix should treat your mail. Every model that sorts new mail, writes a draft or
writes a scheduled report reads this text. Headings and comments like this one are left out.

A rule (mailtrix rule add) always wins over this text. Do not write passwords or other secrets here: the text goes to the
model that you assigned to an account.

mailtrix instructions history      what the text was before
mailtrix instructions rollback 3   takes an earlier text back
-->

## What matters

<!-- Example: Mail from my landlord and my children's school is important. Newsletters never are. -->

## Notifications

<!-- Example: Do not notify me about builds, backups and payments that succeeded. Only notify me about failures. -->

## Reports

<!-- Example: Start with what needs an answer today. Leave out promotions. -->

## Style of my mail

<!-- Example: Short and friendly, in the language of the mail I answer. Sign with "Best, Ann". -->
`;
