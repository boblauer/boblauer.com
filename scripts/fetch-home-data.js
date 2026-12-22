// Fetches upcoming calendar events and labeled school emails, writes them to
// public/data/dashboard.json. Run locally to test, or via the scheduled
// GitHub Actions workflow. Requires: npm install googleapis
//
// Env vars required: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN

const fs = require('fs');
const path = require('path');
const { google } = require('googleapis');

const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN } = process.env;

if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET || !GOOGLE_REFRESH_TOKEN) {
  console.error('Missing one of GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN');
  process.exit(1);
}

const oauth2Client = new google.auth.OAuth2(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET);
oauth2Client.setCredentials({ refresh_token: GOOGLE_REFRESH_TOKEN });

const calendar = google.calendar({ version: 'v3', auth: oauth2Client });
const gmail = google.gmail({ version: 'v1', auth: oauth2Client });

const DAYS_AHEAD = 21;
const EMAIL_LABEL = 'Home Dashboard';

async function fetchCalendarEvents() {
  const now = new Date();
  const end = new Date(now.getTime() + DAYS_AHEAD * 24 * 60 * 60 * 1000);

  const res = await calendar.events.list({
    calendarId: 'primary',
    timeMin: now.toISOString(),
    timeMax: end.toISOString(),
    singleEvents: true,
    orderBy: 'startTime',
    maxResults: 100,
  });

  return (res.data.items || []).map((event) => ({
    id: event.id,
    title: event.summary || '(no title)',
    start: event.start?.dateTime || event.start?.date,
    end: event.end?.dateTime || event.end?.date,
    allDay: !event.start?.dateTime,
    location: event.location || null,
  }));
}

async function fetchSchoolEmails() {
  const listRes = await gmail.users.messages.list({
    userId: 'me',
    q: `label:"${EMAIL_LABEL}" newer_than:14d`,
    maxResults: 20,
  });

  const messages = listRes.data.messages || [];

  const details = await Promise.all(
    messages.map(async (msg) => {
      const full = await gmail.users.messages.get({
        userId: 'me',
        id: msg.id,
        format: 'metadata',
        metadataHeaders: ['Subject', 'From', 'Date'],
      });

      const headers = full.data.payload.headers || [];
      const subject = headers.find((h) => h.name === 'Subject')?.value || '(no subject)';
      const from = headers.find((h) => h.name === 'From')?.value || '';
      const date = headers.find((h) => h.name === 'Date')?.value || '';

      return { id: msg.id, subject, from, date, snippet: full.data.snippet || '' };
    })
  );

  return details;
}

async function main() {
  const [calendarEvents, schoolEmails] = await Promise.all([
    fetchCalendarEvents(),
    fetchSchoolEmails(),
  ]);

  const data = {
    generatedAt: new Date().toISOString(),
    calendarEvents,
    schoolEmails,
  };

  const outputPath = path.join(__dirname, '..', 'public', 'data', 'dashboard.json');
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, JSON.stringify(data, null, 2));

  console.log(`Wrote ${calendarEvents.length} events and ${schoolEmails.length} emails to ${outputPath}`);
}

main().catch((err) => {
  console.error('Failed to fetch dashboard data:', err);
  process.exit(1);
});
