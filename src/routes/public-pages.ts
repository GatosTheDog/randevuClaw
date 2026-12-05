// Public, unauthenticated landing/privacy/terms pages (quick-261205-h5r).
//
// These pages unblock the Google OAuth consent screen's Branding page
// requirements (home page URL + privacy policy URL). They are genuinely
// public/static — plain inline HTML template strings, no templating engine,
// no new dependency, no express.static.
//
// Never reflect request data: none of the handlers below read
// req.query/req.params/req.body — all content is fixed, build-time string
// content (same "never reflect request data" principle as
// src/google/callback.ts).

import { Router, Response } from 'express';
import { GOOGLE_CALENDAR_SCOPE } from '../google/constants';

const CONTACT_EMAIL = 'vagosxristof@gmail.com';

const BASE_STYLE = `
  body { font-family: system-ui, sans-serif; max-width: 700px; margin: 0 auto; padding: 1.5rem; line-height: 1.6; color: #1a1a1a; }
  h1, h2, h3 { margin-top: 1.5em; }
  a { color: #0a5; }
  section[lang="en"] { border-top: 1px solid #ddd; margin-top: 2.5em; padding-top: 1.5em; }
`;

function pageShell(title: string, bodyHtml: string): string {
  return (
    `<!doctype html><html lang="el"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>${title}</title><style>${BASE_STYLE}</style></head><body>${bodyHtml}</body></html>`
  );
}

function sendHtmlPage(res: Response, html: string): void {
  res
    .status(200)
    .set({
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    })
    .send(html);
}

function landingBodyHtml(): string {
  return `
<section lang="el">
  <h1>RandevuClaw</h1>
  <p>
    Το RandevuClaw είναι ένα bot στο Telegram για κρατήσεις ραντεβού, για ελληνικές
    επιχειρήσεις υπηρεσιών — στούντιο pilates, γυμναστήρια, κομμωτήρια και παρόμοιες
    επιχειρήσεις. Οι πελάτες κάνουν κράτηση, αλλαγή ώρας, ακύρωση ή κάνουν ερωτήσεις
    μέσα από μια απλή συνομιλία στο Telegram, χωρίς ξεχωριστή εφαρμογή.
  </p>
  <p>
    <a href="/privacy">Πολιτική Απορρήτου</a> &middot; <a href="/terms">Όροι Χρήσης</a>
  </p>
</section>
<section lang="en">
  <h2>RandevuClaw</h2>
  <p>
    RandevuClaw is a Greek-language Telegram appointment-booking bot for Greek service
    businesses — pilates studios, gyms, hair salons, and similar businesses. Clients book,
    reschedule, cancel, or ask questions through a normal Telegram conversation, with no
    separate app required.
  </p>
  <p>
    <a href="/privacy">Privacy Policy</a> &middot; <a href="/terms">Terms of Service</a>
  </p>
</section>`;
}

function privacyBodyHtml(): string {
  return `
<section lang="el">
  <h1>Πολιτική Απορρήτου</h1>
  <p><em>Τελευταία ενημέρωση: 2026-12-05</em></p>
  <p>
    Αυτή είναι η γνωστοποίηση απορρήτου του RandevuClaw, σχετική με τον ΓΚΠΔ (GDPR), για
    χρήστες στην Ελλάδα ενός συστήματος κρατήσεων ραντεβού μέσω Telegram.
  </p>

  <h2>Δεδομένα που συλλέγουμε από πελάτες</h2>
  <ul>
    <li>
      Το αριθμητικό αναγνωριστικό χρήστη (Telegram user ID) του πελάτη. Σημείωση: κάποιες
      εσωτερικές στήλες της βάσης δεδομένων ονομάζονται ιστορικά "phone" — υπόλειμμα από μια
      παλαιότερη, πλέον εγκαταλελειμμένη, ενσωμάτωση WhatsApp. Μέσω του bot στο Telegram δεν
      συλλέγεται ξεχωριστός αριθμός τηλεφώνου — μόνο το αριθμητικό αναγνωριστικό Telegram.
    </li>
    <li>Το όνομα, το επώνυμο και το όνομα χρήστη (username) του Telegram, όπως τα έχει ορίσει ο ίδιος ο χρήστης στο προφίλ του.</li>
    <li>Εγγραφές κρατήσεων (υπηρεσία, ημερομηνία, ώρα, κατάσταση).</li>
    <li>Εγγραφές συνδρομών/πακέτων και υπολοίπου συνεδριών, όπου η επιχείρηση προσφέρει πακέτα.</li>
    <li>Το περιεχόμενο της συνομιλίας του χρήστη με το bot, το οποίο διατηρείται ώστε ο βοηθός να μπορεί να θυμάται το πλαίσιο της συνομιλίας.</li>
    <li>Αν και πότε δόθηκε συναίνεση.</li>
  </ul>

  <h2>Δεδομένα που συλλέγουμε από ιδιοκτήτες επιχειρήσεων</h2>
  <ul>
    <li>Το αναγνωριστικό Telegram του ιδιοκτήτη.</li>
    <li>Στοιχεία επιχείρησης — όνομα, ωράριο λειτουργίας, υπηρεσίες και τιμές.</li>
    <li>
      Αν συνδεθεί το Google Calendar, ένα OAuth refresh token, το οποίο χρησιμοποιείται
      αποκλειστικά για τη δημιουργία, ενημέρωση και διαγραφή των εκδηλώσεων κράτησης της ίδιας
      της επιχείρησης στο δικό της ημερολόγιο. Το ακριβές scope που ζητείται είναι:
      <code>${GOOGLE_CALENDAR_SCOPE}</code>.
    </li>
  </ul>

  <h2>Δεν πουλάμε τα δεδομένα σας</h2>
  <p>Τα δεδομένα σας δεν πωλούνται ποτέ σε τρίτους.</p>

  <h2>Τρίτοι φορείς</h2>
  <ul>
    <li>Telegram — παράδοση μηνυμάτων.</li>
    <li>Google Gemini API — επεξεργάζεται το κείμενο του μηνύματος για να κατανοήσει το αίτημα.</li>
    <li>Google Calendar API — μόνο το δικό της ημερολόγιο της επιχείρησης, μόνο μετά από ρητή συναίνεση OAuth.</li>
    <li>Neon — φιλοξενία βάσης δεδομένων PostgreSQL.</li>
    <li>fly.io — φιλοξενία της εφαρμογής (περιοχή Άμστερνταμ).</li>
  </ul>

  <h2>Ανάκληση πρόσβασης στο Google Calendar</h2>
  <p>
    Ο ιδιοκτήτης της επιχείρησης μπορεί να ανακαλέσει την πρόσβαση είτε από τις ρυθμίσεις του
    δικού του λογαριασμού Google, είτε απευθείας μέσα από το bot, μέσω της ενέργειας
    αποσύνδεσης στο μενού Ρυθμίσεων.
  </p>

  <h2>Τα δικαιώματά σας (ΓΚΠΔ)</h2>
  <ul>
    <li>Πρόσβαση στα δεδομένα σας.</li>
    <li>Διόρθωση ανακριβών δεδομένων.</li>
    <li>Διαγραφή ("δικαίωμα στη λήθη").</li>
    <li>Ανάκληση συναίνεσης ανά πάσα στιγμή.</li>
  </ul>
  <p>Για αιτήματα, στείλτε email στο <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a>.</p>

  <h2>Διατήρηση δεδομένων</h2>
  <p>
    Τα δεδομένα διατηρούνται μέχρι να ζητηθεί η διαγραφή τους — δεν υπάρχει αυτόματη,
    προγραμματισμένη διαγραφή. Ο ιδιοκτήτης της επιχείρησης μπορεί να ζητήσει πλήρη διαγραφή
    ενός πελάτη (όλες οι κρατήσεις, συνδρομές και το ιστορικό συνομιλίας) μέσω του μενού
    διαχείρισης του bot, ή να αφαιρέσει τον πελάτη από την ενεργή λίστα χωρίς διαγραφή του
    ιστορικού. Οι τελικοί χρήστες μπορούν επίσης να ζητήσουν απευθείας διαγραφή στέλνοντας
    email στην ίδια διεύθυνση.
  </p>

  <h2>Τι ΔΕΝ κάνουμε</h2>
  <ul>
    <li>Δεν χρησιμοποιούμε cookies ή τεχνολογίες ανάλυσης/παρακολούθησης (analytics/tracking).</li>
    <li>Δεν αποθηκεύουμε φωτογραφίες ή αρχεία.</li>
    <li>Δεν επεξεργαζόμαστε απευθείας στοιχεία κάρτας πληρωμής — οι πληρωμές καταγράφονται μόνο ως λογιστική σημείωση από τον ιδιοκτήτη της επιχείρησης, χωρίς καμία επεξεργασία πληρωμών μέσω του συστήματος.</li>
  </ul>
</section>
<section lang="en">
  <h2>Privacy Policy</h2>
  <p><em>Last updated: 2026-12-05</em></p>
  <p>
    This is RandevuClaw's GDPR-relevant disclosure for users of a Telegram-based appointment
    booking system.
  </p>

  <h3>Data we collect from clients</h3>
  <ul>
    <li>
      The client's Telegram numeric user ID. Note: some internal database columns are
      historically named "phone" — a leftover from an earlier, now-discontinued WhatsApp
      integration. No separate phone number is collected via the Telegram bot — only the
      Telegram numeric user ID.
    </li>
    <li>Telegram first name, last name, and username, as set on the user's own Telegram profile.</li>
    <li>Booking records (service, date, time, status).</li>
    <li>Membership/package and session-credit records, where the business offers packages.</li>
    <li>The content of the user's conversation with the bot, retained so the assistant can keep context.</li>
    <li>Whether and when consent was given.</li>
  </ul>

  <h3>Data we collect from business owners</h3>
  <ul>
    <li>The owner's Telegram ID.</li>
    <li>Business details — name, working hours, services, and prices.</li>
    <li>
      If Google Calendar is connected, an OAuth refresh token, used solely to create, update,
      or delete that business's own booking events on the owner's own calendar. The exact
      scope requested is: <code>${GOOGLE_CALENDAR_SCOPE}</code>.
    </li>
  </ul>

  <h3>We do not sell your data</h3>
  <p>Your data is never sold to third parties.</p>

  <h3>Third parties</h3>
  <ul>
    <li>Telegram — message delivery.</li>
    <li>Google Gemini API — processes message text to understand the request.</li>
    <li>Google Calendar API — only the business owner's own calendar, only after explicit OAuth consent.</li>
    <li>Neon — PostgreSQL hosting.</li>
    <li>fly.io — application hosting (Amsterdam region).</li>
  </ul>

  <h3>Revoking Google Calendar access</h3>
  <p>
    The business owner can revoke access either from their own Google Account settings, or
    directly from within the bot via the disconnect action in the Settings menu.
  </p>

  <h3>Your rights (GDPR)</h3>
  <ul>
    <li>Access to your data.</li>
    <li>Rectification of inaccurate data.</li>
    <li>Erasure ("right to be forgotten").</li>
    <li>Withdrawal of consent at any time.</li>
  </ul>
  <p>For requests, email <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a>.</p>

  <h3>Data retention</h3>
  <p>
    Data is retained until deletion is requested — there is no automatic, scheduled deletion.
    A business owner can request full deletion of a client (all bookings, memberships, and
    conversation history) via the bot's admin menu, or remove the client from the active list
    without deleting history. End-users may also request deletion directly by emailing the
    same address.
  </p>

  <h3>What we do NOT do</h3>
  <ul>
    <li>No cookies or analytics/tracking technologies.</li>
    <li>No storage of photos or files.</li>
    <li>No direct processing of card payment details — payments are only recorded as a bookkeeping note by the business owner, with no payment processing through the system itself.</li>
  </ul>
</section>`;
}

function termsBodyHtml(): string {
  return `
<section lang="el">
  <h1>Όροι Χρήσης</h1>
  <p>Η υπηρεσία παρέχεται "ως έχει", χωρίς καμία εγγύηση διαθεσιμότητας ή ακρίβειας.</p>
  <p>
    Οι κρατήσεις που γίνονται μέσω του bot αποτελούν συμφωνία μεταξύ του πελάτη και της
    σχετικής επιχείρησης, όχι με το RandevuClaw — το RandevuClaw είναι μόνο το τεχνικό μέσο
    επικοινωνίας.
  </p>
  <p>Ο διαχειριστής διατηρεί το δικαίωμα αναστολής πρόσβασης σε περίπτωση καταχρηστικής ή κακόβουλης χρήσης.</p>
  <p>Εφαρμοστέο δίκαιο: Ελλάδα.</p>
  <p>Επικοινωνία: <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a>.</p>
</section>
<section lang="en">
  <h2>Terms of Service</h2>
  <p>The service is provided "as is", with no warranty of any kind regarding availability or accuracy.</p>
  <p>
    Bookings made through the bot are an agreement between the client and the relevant
    business, not with RandevuClaw — RandevuClaw is only the technical means of communication.
  </p>
  <p>The operator reserves the right to suspend access for abusive or malicious use.</p>
  <p>Governing jurisdiction: Greece.</p>
  <p>Contact: <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a>.</p>
</section>`;
}

export const publicPagesRouter = Router();

publicPagesRouter.get('/', (_req, res) => {
  sendHtmlPage(res, pageShell('RandevuClaw', landingBodyHtml()));
});

publicPagesRouter.get('/privacy', (_req, res) => {
  sendHtmlPage(res, pageShell('RandevuClaw — Πολιτική Απορρήτου / Privacy Policy', privacyBodyHtml()));
});

publicPagesRouter.get('/terms', (_req, res) => {
  sendHtmlPage(res, pageShell('RandevuClaw — Όροι Χρήσης / Terms of Service', termsBodyHtml()));
});
