# Recipe Box

A recipe app for Android and iPhone. Paste a link from a recipe website and it:

1. downloads the page and pulls out the title, photo, servings, times, ingredients and steps,
2. lets you check and edit it (category, notes and so on),
3. saves it as a nicely formatted **Google Doc** in your shared Drive folder, sorted into a subfolder per category:

```
Family Recipes/            ← your shared folder
├── Recipe Index           ← spreadsheet of every recipe (sortable/filterable)
├── Desserts/
│   └── Best Chocolate Chip Cookies
├── Mains/
└── Soups & Salads/
```

In the app you can search by name or ingredient, filter by category, tick off ingredients while cooking, move a recipe to another category, or delete it.

It has two parts, and neither costs anything:

- **The server** is a Google Apps Script ([Code.gs](Code.gs)) that runs under your Google account. It downloads recipes and does all the work in Drive.
- **The app's screen** ([docs/](docs)) is a web page hosted on **GitHub Pages**. You add it to your phone's home screen like an app. It talks to the server over the internet, and every request carries a **passcode** so nobody else can touch your recipes.

## One-time setup (about 15 minutes, on a computer)

### 1. Set up the server
1. Go to <https://script.google.com> and open the **Recipe Box** project (or click **New project** and name it `Recipe Box`).
2. Replace everything in `Code.gs` with the contents of [Code.gs](Code.gs).
3. Click the ⚙️ **Project Settings** icon, tick **Show "appsscript.json" manifest file in editor**, go back to the editor, and replace `appsscript.json` with [appsscript.json](appsscript.json). (Change the time zone if you like.)
4. If the project has an **Index** file from the old version, you can delete it (⋮ next to it → **Delete**). It isn't used any more.
5. Click 💾 **Save**.

### 2. Choose a passcode
1. Still in Apps Script, click ⚙️ **Project Settings** and scroll to **Script properties** → **Add script property**.
2. Property: `APP_PASSCODE`. Value: a passcode of **at least 6 characters** that isn't used anywhere else, such as three random words. Click **Save script properties**.

Each phone asks for this passcode once and remembers it. To change it later, edit the value here; every phone will ask for the new one. After 10 wrong tries in 15 minutes the server refuses everyone for a while.

### 3. Deploy the server
1. Click **Deploy → Manage deployments**, then ✏️ on your web app (or **Deploy → New deployment** → ⚙️ → **Web app** if there's none yet).
2. Set **Execute as: Me** and **Who has access: Anyone**. (*Anyone* is needed so the GitHub Pages app can reach it without a Google sign-in. The passcode is what keeps others out.)
3. Version: **New version** → **Deploy**. The first time, click **Authorize access** → **Advanced → Go to Recipe Box (unsafe)** → **Allow**. That warning is expected for your own script.
4. Copy the **Web app URL** (ends in `/exec`).

### 4. Connect the app to the server
1. Open [docs/config.js](docs/config.js) and paste the `/exec` link between the quotes.
2. Save it and push it to GitHub (Claude Code does this for you).

### 5. Turn on GitHub Pages
1. On GitHub, open the repo → **Settings → Pages**.
2. Under *Build and deployment*: **Source: Deploy from a branch**, **Branch: main**, folder **/docs** → **Save**.
3. After a minute the page shows your app's address, like `https://<your-user>.github.io/recipe-box/`.

On a free GitHub account, Pages only works for a **public** repository, and the Pages site itself can always be opened by anyone with the address. That's fine: the code has no secrets, your recipes stay in Google Drive, and the server answers nothing without the passcode.

### 6. Point it at your shared folder (first time only)
1. Open the app address, enter the passcode. If no folder is set yet it opens on Settings.
2. In Google Drive, open your shared recipe folder, copy its link from the address bar, paste it in, and tap **Use this folder**.

The folder can be in My Drive (shared with others) or in a Shared Drive — the Google account that owns the script just needs edit access.

### 7. Put it on your phones
- **iPhone:** open the app address in **Safari** → Share button → **Add to Home Screen**.
- **Android:** open it in **Chrome** → ⋮ menu → **Add to Home screen** (or **Install app**).

No Google sign-in is needed on the phone. If you used the old Apps Script link on your home screen, delete that icon.

## Using it
1. Copy a recipe link (from Safari, Chrome, Instagram, wherever).
2. Open Recipe Box → **＋ Add** → paste → **Get**.
3. Check the category it picked (it guesses from the website), fix anything, add notes → **Save to Drive**.

If a site blocks downloads (NYT Cooking and some paywalled sites do) or the page has no recipe data, the app fills in what it can and you type or paste the rest. You can also add a family recipe by hand with no link at all.

### Optional: add it to the iPhone Share menu
This lets you tap **Share → Save Recipe** from any recipe page:
1. Open the **Shortcuts** app → **＋**.
2. Tap the ⓘ at the bottom → turn on **Show in Share Sheet**, and set it to receive **URLs** and **Safari web pages**.
3. Add the action **URL Encode** (input: *Shortcut Input*).
4. Add the action **Open URLs** with your app address followed by `?url=` and the *URL Encoded Text* variable, e.g. `https://<your-user>.github.io/recipe-box/?url=`.
5. Name it `Save Recipe`.

The app opens with the link already imported. (On Android the same `?url=` trick works with the free *HTTP Shortcuts* app, or just copy and paste.)

## Notes
- **Recipes you drop straight into Drive** (PDFs, photos, Docs) show up after **Settings → Find new files in Drive**. They're linked to the original file. Photos named `Name pt.1`, `Name pt.2` become one recipe.
- Categories come from the subfolders in your shared folder (including one level of sub-subfolders, shown as `Desserts › Cakes & Cheesecakes`). Make a new one with **＋ New category…** in the dropdown, or just create a subfolder in Drive.
- The **Recipe Index** spreadsheet is what the app reads to list recipes. Add, move and delete recipes through the app so it stays in sync. If you delete a Doc straight from Drive, also delete its row in the spreadsheet.
- **Updating the app's screen** (anything in `docs/`): push it to GitHub and GitHub Pages updates within a minute or two. Claude Code pushes automatically when it finishes a reply. On the phone, close and reopen the app to get the new version.
- **Updating the server** (`Code.gs`): once *Automatic server updates* below is set up, merging a change to `Code.gs` or `appsscript.json` into `main` uploads it to Apps Script and publishes a new version by itself (watch it under the repo's **Actions** tab). Without it: paste the new code into Apps Script, then **Deploy → Manage deployments → ✏️ → Version: New version → Deploy**. Either way the `/exec` link stays the same, so `config.js` doesn't change.
- **Lost or shared phone:** change `APP_PASSCODE` in Apps Script. Every phone has to enter the new passcode. **Settings → Forget passcode on this phone** clears it from one phone.

## Automatic server updates (one-time setup)
A GitHub Action ([.github/workflows/deploy-apps-script.yml](.github/workflows/deploy-apps-script.yml)) uses Google's `clasp` tool to send `Code.gs` and `appsscript.json` to Apps Script and publish them as a new version of your existing web app, so the `/exec` link never changes. To let it in:

1. **Turn on the Apps Script API** for your Google account: open <https://script.google.com/home/usersettings> and switch **Google Apps Script API** on.
2. **Sign in once with clasp** on your computer (needs [Node.js](https://nodejs.org)), with the Google account that owns the script:
   ```powershell
   npx --yes @google/clasp@2.4.2 login
   ```
   A browser opens; sign in and click **Allow**. This writes a login file at `%USERPROFILE%\.clasprc.json`.
3. **Give that login to GitHub as a secret**, then delete the local copy:
   ```powershell
   Get-Content -Raw "$HOME\.clasprc.json" | & "C:\Program Files\GitHub CLI\gh.exe" secret set CLASPRC_JSON --repo reefrenewaljoe/recipe-box
   ```
   ```powershell
   Remove-Item "$HOME\.clasprc.json"
   ```
4. **Tell it which script and deployment** (these aren't secrets): add two repository variables under **Settings → Secrets and variables → Actions → Variables**:
   - `APPS_SCRIPT_ID`: Apps Script → ⚙️ Project Settings → **Script ID**.
   - `APPS_SCRIPT_DEPLOYMENT_ID`: the part of your `/exec` link between `/s/` and `/exec`.
5. **Test it:** repo → **Actions** → *Deploy server to Apps Script* → **Run workflow**.

The login file can manage every Apps Script project in that Google account. GitHub stores it encrypted, never shows it in logs, and doesn't give it to pull requests from other people's copies of the repo. To cut it off at any time, remove **clasp** at <https://myaccount.google.com/permissions> or delete the `CLASPRC_JSON` secret.

Each run replaces what's in the Apps Script editor with what's on GitHub (and removes any other files there, like the old **Index**), so make server changes on GitHub, not in the editor.
