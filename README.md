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

It runs on Google Apps Script under your Google account, so there's nothing to install from an app store and nothing to pay for.

## One-time setup (about 10 minutes, on a computer)

### 1. Create the script
1. Go to <https://script.google.com> and click **New project**. Name it `Recipe Box`.
2. Replace everything in `Code.gs` with the contents of [Code.gs](Code.gs).
3. Click **＋** next to *Files* → **HTML**, name it `Index` (no `.html`), and paste in [Index.html](Index.html).
4. Click the ⚙️ **Project Settings** icon, tick **Show "appsscript.json" manifest file in editor**, go back to the editor, and replace `appsscript.json` with [appsscript.json](appsscript.json). (Change the time zone if you like.)
5. Click 💾 **Save**.

### 2. Deploy it as a web app
1. Click **Deploy → New deployment**. Click the ⚙️ next to *Select type* and choose **Web app**.
2. Set **Execute as: Me** and **Who has access:**
   - **Only myself** if you're the only one adding recipes, or
   - **Anyone with Google account** if family members should be able to add recipes too. (Anyone who has the link can then use it, so only share the link with people you trust.)
3. Click **Deploy**, then **Authorize access**. Google will warn *"Google hasn't verified this app"* — that's expected for your own script. Click **Advanced → Go to Recipe Box (unsafe)** → **Allow**.
4. Copy the **Web app URL** (ends in `/exec`). That's your app.

### 3. Point it at your shared folder
1. Open the web app URL. It opens on the Settings screen.
2. In Google Drive, open your shared recipe folder, copy its link from the address bar, paste it in, and tap **Use this folder**.

The folder can be in My Drive (shared with others) or in a Shared Drive — your account just needs edit access.

### 4. Put it on your phones
- **iPhone:** open the web app URL in **Safari** → Share button → **Add to Home Screen**.
- **Android:** open it in **Chrome** → ⋮ menu → **Add to Home screen**.

You'll need to be signed in to Google in that browser.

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
4. Add the action **Open URLs** with: `YOUR_WEB_APP_URL?url=` followed by the *URL Encoded Text* variable.
5. Name it `Save Recipe`.

The app opens with the link already imported. (On Android the same `?url=` trick works with the free *HTTP Shortcuts* app, or just copy and paste.)

## Notes
- Google shows a small *"This application was created by a Google Apps Script user"* bar on top of the page. That's normal for Apps Script web apps.
- **Recipes you drop straight into Drive** (PDFs, photos, Docs) show up after **Settings → Find new files in Drive**. They're linked to the original file. Photos named `Name pt.1`, `Name pt.2` become one recipe.
- Categories come from the subfolders in your shared folder (including one level of sub-subfolders, shown as `Desserts › Cakes & Cheesecakes`). Make a new one with **＋ New category…** in the dropdown, or just create a subfolder in Drive.
- The **Recipe Index** spreadsheet is what the app reads to list recipes. Add, move and delete recipes through the app so it stays in sync. If you delete a Doc straight from Drive, also delete its row in the spreadsheet.
- **Updating the code later:** paste in the new code, then **Deploy → Manage deployments → ✏️ → Version: New version → Deploy**. The URL stays the same.
- **GitHub backup:** this folder is a private GitHub repo. Changes made with Claude Code are committed and pushed automatically when Claude finishes a reply.
