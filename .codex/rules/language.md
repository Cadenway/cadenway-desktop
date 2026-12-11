# Language

Everything written in this repository is in **English**: source code, identifiers, comments and
docblocks, documentation, agent prompts, rules, skills, hook messages, test titles, commit messages,
branch names, pull request titles and descriptions.

**No French text anywhere in the sources** but one place: the offline page's French catalog
(`fallback/locale/messages.fr.json`). The shell's own copy is English in
`fallback/locale/messages.json`, chosen by key; the page picks the French catalog when the system
language is French. The application's screens are the web application's: their copy and its French
translation live in cadenway-webapp, never here. Text quoted from the mockup (screen names such as
`App.dc.html`) stays as it is, inside code formatting.

Keep UI strings out of logic. No emojis. The conversation with the user follows the user's language.
