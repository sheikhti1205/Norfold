/**
 * Release notes written for readers.
 *
 * The update catalogue carries machine facts (version, build, artifacts) and a
 * short `summary` written by CI. That summary is a commit subject, so it is
 * never shown as the story of a release. This module owns the reader-facing
 * story instead: what the release is about, what changed, and which capabilities
 * are new.
 *
 * A note is keyed by the exact version the build reports. Versions without a
 * note are shown honestly as having no written notes in this build; nothing
 * falls back to a commit subject or invents a change.
 */
export interface ReleaseFeatureNote {
  /** A capability the reader can now use, in one sentence. */
  summary: string;
  /** A canonical destination id; the route is resolved where it is rendered. */
  destinationId?: string;
}

export interface ReleaseNote {
  versionName: string;
  /** One or two sentences: what this release is about. */
  about: string;
  /** Improvements and fixes a reader can notice. */
  changes: readonly string[];
  /** Capabilities that are new in this release. */
  features: readonly ReleaseFeatureNote[];
}

export const RELEASE_NOTES: readonly ReleaseNote[] = [
  {
    versionName: "0.24.0",
    about:
      "This release asks Google Play to update an old build before you carry on, and leaves the chat tab's top bar as you left it.",
    changes: [
      "When this build is behind the one on Google Play, the app asks Play to bring you up to date before you keep using it.",
      "Chats no longer turns on the top bar by itself. Automatic, top, bottom and side navigation are still in Appearance, and only a choice you make there changes it.",
      "Turning motion down in Appearance now stops animation on every screen, not on most of them.",
      "A profile photo you pick now appears in the preview before you save it.",
      "Avatars, link previews and the map load only from addresses the app trusts.",
    ],
    features: [],
  },
  {
    versionName: "0.23.0",
    about:
      "This release asks for an approximate location instead of your precise one, and says plainly what meeting another reader involves.",
    changes: [
      "Location now asks for your area, not your exact position. Picking a point on the map still sets where a report belongs.",
      "A page of report photos now takes one signing request instead of one per photo, so a busy report page starts loading sooner.",
      "The terms now describe the risk of meeting someone from a report and name what Norfold is not responsible for.",
    ],
    features: [],
  },
  {
    versionName: "0.22.0",
    about:
      "This release makes an interrupted account deletion finish cleanly instead of leaving you stuck.",
    changes: [
      "If an account deletion stopped after your profile was removed, the app now opens a screen that finishes the deletion instead of asking you to set up a profile again.",
      "Deletion stops accepting new file records as soon as it is admitted: a record that already reached the database finishes first, and any record that starts afterwards is refused. The cleanup does not certify that the bucket ends up completely empty.",
      "If you asked us to delete an account you can no longer sign in to, that request can now be carried out from our side.",
    ],
    features: [],
  },
  {
    versionName: "0.21.1",
    about:
      "This release fixes the crashes and dead ends around maps, Google sign-in and chat files.",
    changes: [
      "Opening a map no longer crashes the screen on Android.",
      "If the Google account sheet cannot list an account, sign-in now offers Google's own page in your browser and says why. Cancelling ends the flow instead of opening a browser tab behind you.",
      "The app checks what a file actually contains before playing it inline, not only what its name claims.",
      "A reply that reaches the screen but cannot be saved to this device now says so instead of looking saved.",
      "When you change who can contact you more than once, your newest choice is the one that stays.",
    ],
    features: [],
  },
  {
    versionName: "0.21.0",
    about:
      "This release lets you take the Insights page with you, and messages send reliably again.",
    changes: [
      "Insights has an Export PDF button. On Android the file is saved to Downloads; on the web it downloads to your computer.",
      "The exported page carries the same counts, charts and rating summary the screen shows, so the file cannot disagree with the app.",
      "Messages send reliably again: a rules check on the server had been rejecting every new message.",
    ],
    features: [
      { summary: "Export your Insights summary as a PDF file." },
    ],
  },
  {
    versionName: "0.20.1",
    about:
      "This release fixes signing in with Google on a phone that could not show the account sheet.",
    changes: [
      "When the Google account sheet closes without listing an account, the app now opens Google's own sign-in page instead of saying sign-in is unavailable.",
      "Phones where the account sheet already works take the same path as before.",
    ],
    features: [],
  },
  {
    versionName: "0.20.0",
    about:
      "This release makes signing in with Google dependable, and the privacy notice now names every service the app actually contacts.",
    changes: [
      "Signing in with Google no longer waits forever if the account sheet closes without an answer. The app tries once more, then tells you what went wrong instead of leaving a spinner.",
      "The privacy notice separates the map used by the picker from the one used by small report previews, and names the services that load pictures and embeds on your device.",
      "You can report a bad AI answer straight from the chat transcript.",
      "Publishing a report now asks you to accept the rules first.",
    ],
    features: [],
  },
  {
    versionName: "0.19.4",
    about:
      "This release brings sign-in and links back into the app: a link that belongs to Norfold now opens Norfold instead of a browser tab.",
    changes: [
      "A recovery link, a shared link, or the return step of signing in with Google opens the app rather than a browser page.",
      "The Play build is recognised when Android checks which app owns a Norfold link, so the link no longer falls through to the browser.",
    ],
    features: [],
  },
  {
    versionName: "0.19.3",
    about:
      "This release fixes opening a report: tapping a report now keeps it open instead of returning you to the feed.",
    changes: [
      "A report opened from the feed, a notification, a chat or a shared link stays on screen.",
      "On a phone a report opens as its own page, and Back returns you to the feed you left.",
    ],
    features: [],
  },
  {
    versionName: "0.19.2",
    about:
      "This release trims the installed app: the build now leaves out code and resources nothing in Norfold uses, so it takes less space on your phone.",
    changes: [
      "The app ships without unused code and resources, so the installed size is smaller.",
    ],
    features: [],
  },
  {
    versionName: "0.19.1",
    about:
      "This release tidies the Updates page on a phone: its heading now fits the header instead of trailing off.",
    changes: [
      "The Updates page uses a short name, so its heading is not cut short beside the header controls.",
    ],
    features: [],
  },
  {
    versionName: "0.19.0",
    about:
      "This release is about the shape of the app: chat, search and settings share one rounded surface, attachments sit inside the composer, the phone bar spans the screen, and links arrive already drawn.",
    changes: [
      "Several photos sent together now all arrive, instead of the first one holding back the rest.",
      "A photo that is still on its way says it is loading instead of claiming it is unavailable.",
      "Documents you pick wait in the composer as a named chip, each with one remove control, and are uploaded only when you send.",
      "Messages, link cards and media never take more than 70% of the conversation width, and each keeps its own proportions.",
      "A link arrives with its preview already drawn, and scrolling back no longer opens an empty card while the detail loads.",
      "Chat lists, conversation info, settings and search results use the same rounded surface, with real spacing and inset dividers instead of full-width lines.",
      "Changing mute in a conversation happens in the background: the conversation stays readable and its other actions stay available.",
      "The phone bottom bar spans the whole width, and names every destination only when all four names fit.",
      "Chats can use a top bar, a floating bottom bar or a side rail, chosen in Appearance and kept across sessions.",
      "Profile edits save in place, the camera control opens the photo picker directly, and phone verification opens beside the number.",
      "Reports and feedback accept PDF and plain-text documents, and the attachment row names the file and the size it may take.",
      "An Android update now downloads and installs with its progress shown in place, instead of failing as soon as it starts.",
    ],
    features: [
      { summary: "Send several photos at once and watch each one arrive." },
      { summary: "Attach PDF or text documents to a report, a chat message or a feedback note." },
      { summary: "Choose automatic, top, bottom or side navigation in Appearance.", destinationId: "appearance" },
      { summary: "Find people and past conversations with one shared search that keeps each screen's own scope.", destinationId: "search" },
      { summary: "Receive Android updates inside the app and see the download and install progress where you started it." },
    ],
  },
  {
    versionName: "0.18.1",
    about:
      "This release is a small fix you can see: photos inside posts and comments load the first time you open the app.",
    changes: [
      "Photos inside a post or a comment now come up the first time you open the app, instead of staying blank until you open that page again.",
    ],
    features: [],
  },
  {
    versionName: "0.18.0",
    about:
      "This release is about moving files and messages in and out of Norfold: share from another app, save a photo or document to the device, and clear or forward several messages at once.",
    changes: [
      "The strip above content no longer starts blank at the top edge: pages begin clear of the camera cutout and scroll under it.",
      "The emoji, sticker and GIF pane keeps the height you chose for each account and screen shape, so it reopens where you left it, and you can drag it to a new height.",
      "The picker uses smaller tiles that keep whole columns at any width, and shows a larger preview when you hold a tile on a phone or rest on it with a mouse.",
      "A voice note shows progress on each bar, seeks when you drag the waveform or use the arrow keys, and offers a speed control while it plays.",
      "A link card with no usable picture shows a small site icon instead of an empty image area.",
      "Downloaded models use the same row layout as Settings, with one action at the end and a reserved line for download progress.",
      "A failed Android update now names the cause: the connection, free space, install permission, an incompatible build, or a download that could not be verified.",
      "Android updates now download instead of failing as soon as they start.",
    ],
    features: [
      { summary: "Share a file or photo to Norfold from another app's share sheet." },
      { summary: "Save a delivered file or photo to your device, or download it on the web." },
      { summary: "Select several messages in a conversation and delete them for yourself in one step." },
      { summary: "Choose whether the app hides the status and navigation bars in Appearance.", destinationId: "appearance" },
      { summary: "Select several messages in a conversation and forward them to another conversation, one after another." },
    ],
  },
  {
    versionName: "0.17.1",
    about:
      "This release updates one of the tools the project uses while it is built. Nothing you see or do in the app changes.",
    changes: [
      "A development-only library that reads file patterns during the build was updated to a release that fixes a limit on how many patterns one call can handle. It is not part of the app that ships.",
    ],
    features: [],
  },
  {
    versionName: "0.17.0",
    about:
      "This release is about getting in and staying in touch: sign-up and sign-in finish in one step, chat keeps both people in time, and an Android phone gives the whole screen to the page.",
    changes: [
      "Creating an account saves the password you chose once and keeps you signed in, and the confirmation link in the email lands back in the app with you signed in.",
      "Changing your password in Settings saves straight to the account, with no reset email and no lost session.",
      "A sent message appears as soon as the server accepts it instead of waiting for the mailbox to refresh, and a dropped connection reconnects on its own.",
      "Chat notifications name the person and show the message, and they clear when you read that conversation.",
      "On Android the app draws edge to edge and hides the status and navigation bars; a swipe from the edge brings them back for a moment.",
      "The Google Play build is updated by Play alone and no longer installs updates itself; the direct download still updates in the app.",
      "The landscape layout rounds the column beside the navigation rail, so the rail and the page no longer meet in a square edge.",
    ],
    features: [
      { summary: "Reply to a chat straight from its notification." },
      { summary: "Request account deletion from a public page that works without signing in." },
    ],
  },
  {
    versionName: "0.16.0",
    about:
      "This build gathers the 0.16 line into one release: a chat that floats over the page you are reading, person cards anywhere a name appears, and a choice of navigation and reaction styles.",
    changes: [
      "Chat opens in a compact window over the page you were on, minimizes to its header, and keeps its draft, staged photos and recording.",
      "The recorder, the preview and the sent note draw the same voice wave, with one bar thickness and a visible gap on a narrow phone.",
      "Every name opens a person card with their photo, username, a short bio and one clear action: Add friend, or Message once you are friends.",
      "Personalization offers Automatic, bottom bar and side rail navigation, with adaptive, colorful and monochrome reactions.",
      "On-device chat and photo analysis have been removed. AI chat uses your own provider key; local search and the sentence model remain.",
    ],
    features: [
      { summary: "Keep a chat open while you use another page, then open it as the full conversation when you need the room." },
      { summary: "Open a person card anywhere a name appears, then their profile, their chat or a friend request from it." },
      { summary: "Choose the navigation layout and the reaction style in Personalization.", destinationId: "appearance" },
    ],
  },
  {
    versionName: "0.16.0-beta.3",
    about:
      "Chat can float over the page you are reading, and voice notes share one wave from recording to delivery.",
    changes: [
      "Chat opens in a compact window over the page you were on. Start from the chat button, pick a recent conversation or search for someone, then minimize it to its header, restore it, or open the full Chats screen. A minimized window keeps its draft, staged photos and recording.",
      "The recorder, the preview and the sent note draw the same voice wave: one bar thickness and a visible gap on a narrow phone. The recording clock is a single rule that fills over a minute and restarts, and a small mark fills in for each minute recorded.",
    ],
    features: [
      { summary: "Keep a chat open while you use another page, then open it as the full conversation when you need the room." },
    ],
  },
  {
    versionName: "0.16.0-beta.2",
    about:
      "This build refines how reports and people look, and lets you choose how navigation and reactions appear.",
    changes: [
      "Report cards show the status beside the title, and category and location sit with the author as icons. Hover, focus or tap an icon to read its label.",
      "A report's page puts its type and recovery state in badges under the title, so both are read at a glance instead of as notes in the heading.",
      "Every name opens a person card with their photo, username, a short bio and one clear action: Add friend, or Message once you are friends. Tap a name on a phone, or rest on it with a mouse.",
      "Personalization offers Automatic, bottom bar and side rail navigation, with adaptive, colorful and monochrome reactions. A report preview shows each choice.",
      "Menus, popovers and toasts share one lifted surface style, and a toast clears the phone's home indicator.",
    ],
    features: [
      { summary: "Open a person card anywhere a name appears, then their profile, their chat or a friend request from it." },
      { summary: "Choose the navigation layout and the reaction style in Personalization.", destinationId: "appearance" },
    ],
  },
  {
    versionName: "0.16.0-beta.1",
    about:
      "This build rounds out chat, search and navigation, and trims the on-device AI to the two jobs the hardware can run: local search and the sentence model.",
    changes: [
      "On-device chat and photo analysis have been removed. AI chat uses your own provider key, the local search helper and sentence model remain, and files from older downloaded models are found on upgrade and offered for removal.",
      "Downloaded models offer Try again when the device cannot be checked. Unsupported devices are told the helper needs a 64-bit ARM device.",
      "You can rate Norfold once per account and edit your rating later. The server calculates the average, and ratings of other people's reports stay read-only.",
      "Feed updates no longer identify posts on the shared channel. An update about one post reaches only the people who can see that post.",
      "AI chat now separates invalid keys, blocked accounts, exhausted quotas and rate limits. Interrupted answers are marked incomplete, and refusals are not saved as replies.",
      "Message order stays stable after reopening or restoring a device backup. When the backup limit is reached, the app asks you to remove an old backup.",
      "Search retries the operation that failed, describes empty places more accurately, announces which filter a chip clears, and keeps your distance changes while locating.",
      "Photo privacy clears all stripped WebP metadata flags. Animated GIFs keep their animation, and an oversized GIF becomes a still with a note that only sampled frames were seen.",
      "Screen readers announce reaction counts only after your own action changes them.",
      "Shared-report links accept uppercase letters, and Android update versions are ordered correctly for prereleases.",
    ],
    features: [
      { summary: "Send documents, video and audio files in a chat." },
      { summary: "Use emoji, stickers and GIFs in every composer." },
      { summary: "Settings opens in a floating window, with your profile inside it, so the screen you were on stays behind it." },
      { summary: "Desktop navigation uses a pinned side rail and a rebuilt account menu." },
      { summary: "Search is one floating surface with a filter tray and a calendar.", destinationId: "search" },
      { summary: "Insights and Reactions screens sit in the activity area." },
      { summary: "The report viewer is built around the report, and comments have their own surface." },
    ],
  },
  {
    versionName: "0.15.0-beta.1",
    about:
      "The chat update: replies you can jump to, photo albums in one bubble, pinned messages, and a report flow that sends only the excerpts you choose.",
    changes: [
      "The sender's composition time travels with a send, so both people group the same photo batch and see the same clock instead of measuring upload time.",
      "Google sign-in completes in the system browser when the device has no usable credential, then returns to the app through the verified callback.",
      "A reported unsent message keeps one hidden local copy for 24 hours so staff can review it. It is never shown, synced or included in backups, and it is deleted when the window ends.",
    ],
    features: [
      { summary: "Tap a reply's quoted reference to jump to the original and ring it. Reduced motion keeps a static ring." },
      { summary: "Photos sent together appear in one bubble, and tapping any photo opens the shared viewer at that photo." },
      { summary: "Pin up to three messages in a connected conversation. Pin and Unpin sit in the long-press menu." },
      { summary: "Reporting a person sends the five most recent messages by default. You can send fewer or up to twenty, and staff see only the excerpts you selected." },
    ],
  },
  {
    versionName: "0.14.0-beta.1",
    about:
      "The product became Norfold. The logo and the findbackapp.social address stayed the same.",
    changes: [
      "The name, app label, sign-in, help, legal and About copy, and share previews now say Norfold.",
      "The accent named FindBack Blue is now Blue.",
      "Technical identifiers, including the Android application id and stored data, were kept, so existing accounts and reports carry over.",
    ],
    features: [],
  },
  {
    versionName: "0.10.0-beta.1",
    about:
      "This version corrected the version line. An earlier 1.0.0 label promised a stable release that never shipped, so the project returned to the pre-1.0 beta line.",
    changes: [
      "Work from the period labelled 1.0.0 is kept under this corrected beta version. Nothing was removed.",
      "No Android download was published for this version.",
    ],
    features: [],
  },
  {
    versionName: "0.9.0-beta.1",
    about:
      "An earlier beta that refreshed the Help landing, moved to a neutral palette, and closed a round of security work.",
    changes: [
      "Help gained a new landing page.",
      "The palette moved to neutral colours.",
      "A round of security work landed in the same beta.",
      "Archived downloads from this release have not been verified for in-app installation.",
    ],
    features: [],
  },
];

const BY_VERSION = new Map(RELEASE_NOTES.map((note) => [note.versionName, note]));

/** The written notes for one exact version, or null when none exist yet. */
export function releaseNoteFor(versionName: string): ReleaseNote | null {
  return BY_VERSION.get(versionName) ?? null;
}
