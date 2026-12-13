# NexusTeam Portal (Supabase version)

## Run it
Keep index.html, styles.css, storage.js and app.js in one folder and open it through a
web server, not by double-clicking the file:

    python -m http.server 5500        (then open http://localhost:5500)

VS Code "Live Server" also works. To let your team use it, upload the four files to any
static host (Netlify, Vercel, GitHub Pages).

## First sign in
Username: admin   Password: password123
Change this password in Settings straight away.

## Database
supabase_setup.sql is already applied to your project. You only need it for a new project,
and there the 6 tables must be created first.

The tables are locked (Row Level Security on, no policies, on purpose). The app reads and
writes only through the app_* functions, which check the signed-in session.
Supabase "Advisors" will list these as notices and warnings; that is expected for this design.

## Good to know
- Member passwords are stored as readable text because the Team Members screen shows them.
- There is no limit on wrong sign-in attempts, so use strong passwords.
- Files (up to 10 MB each) are stored inside the database. The free plan's database is
  small (500 MB), so heavy file sharing will fill it.
- The screen loads the latest 2000 messages.
