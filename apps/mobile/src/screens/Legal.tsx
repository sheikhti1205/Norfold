import type { ReactNode } from "react";
import { Link } from "react-router";
import { SettingsGroup, SettingsPage } from "../components/settings";

/**
 * The three consumer documents: Terms of use, Privacy policy and Community
 * guidelines.
 *
 * ONE owner for the wording. The three documents describe the same app, so
 * they live in one file and cannot drift apart.
 *
 * Copy follows current report/recovery, R4 messaging and M3 retention contracts.
 * Peer history is durable device data; optional cloud AI Chat is session memory.
 * Safety retention is deliberate, not a promise to erase every record.
 * Owner/legal release review remains separate from engineering verification.
 */

function Paragraph({ children }: { children: ReactNode }) {
  return <p className="text-sm leading-relaxed text-on-surface-variant">{children}</p>;
}

/** Terms of use. */
export function Terms({ publicView = false }: { publicView?: boolean }) {
  return (
    <SettingsPage
      title="Terms of use"
      description="What Norfold is, and what each of us is responsible for."
      backTo={publicView ? "/" : "/settings"}
      backState={publicView ? { showPublic: true } : undefined}
      backLabel={publicView ? "Back to Norfold" : "Back to Settings"}
    >
      <Paragraph>Revised 11 December 2026. Norfold was previously known as FindBack; findbackapp.social remains the current service address. This revision adds what applies when you meet another reader, and the limits of what Norfold can promise about other people.</Paragraph>
      <SettingsGroup title="What Norfold is">
        <Paragraph>
          Norfold is a place to report a lost or found item, to search what other people have
          reported, and to discuss those reports. It is a record of what people say they have lost
          or found — it is not a guarantee that any item is really lost, really found, or really
          yours.
        </Paragraph>
        <Paragraph>
          These terms apply to everyone who uses Norfold, and this page is the full text of the
          terms that apply to you.
        </Paragraph>
      </SettingsGroup>

      <SettingsGroup title="What you post">
        <Paragraph>
          You are responsible for what you post: the report, the description, the photos you add and
          the comments you write are yours. Only post items you actually lost or found, and only
          photos you took yourself or have the right to share.
        </Paragraph>
        <Paragraph>
          Other readers can see your report, its photos and the comments you write, so keep it
          about the item rather than about people.
        </Paragraph>
        <Paragraph>
          You can edit or delete your own report, subject to recovery and safety restrictions,
          change its status when allowed, and delete your own comments. Recovery-linked ratings
          are available to the people involved in a completed return, not to every report reader.
        </Paragraph>
      </SettingsGroup>

      <SettingsGroup title="Optional AI features">
        <Paragraph>
          AI Chat is optional and works through the cloud provider you choose in Settings. The
          messages you send, and the conversation context needed to answer them, go to that
          provider. Possible Matches uses report text, category, date and location; its similarity
          scores are not probabilities. Optional on-device helpers can suggest report fields such as
          a title, description and date. You can review and edit suggestions; nothing is published
          automatically. This beta does not compare or analyze photos.
        </Paragraph>
        <Paragraph>
          AI answers can be wrong, incomplete or out of date. Check anything important against the
          report itself.
        </Paragraph>
      </SettingsGroup>

      <SettingsGroup title="Messages and safety">
        <Paragraph>
          Private messages between people are separate from AI Chat. A message request starts
          with text; image sharing is available after connection. You can block a person or
          report abuse. Messages are not end-to-end encrypted, and reporting content can preserve
          a limited safety copy for authorized staff review.
        </Paragraph>
      </SettingsGroup>

      <SettingsGroup title="Availability and changes">
        <Paragraph>
          The app is provided as it is. We do not promise that a report will be seen, that a match
          will be found, or that the service will always be available.
        </Paragraph>
        <Paragraph>
          These terms can change as the app changes. The version shown here is the one that
          applies while you use the app.
        </Paragraph>
      </SettingsGroup>

      <SettingsGroup title="Meeting another reader">
        <Paragraph>
          Norfold connects people who report items. Arranging a meeting, a handover or an exchange
          is between you and the other person: Norfold does not arrange it, attend it or supervise
          it.
        </Paragraph>
        <Paragraph>
          We do not run background checks and we do not verify that a reader is who they say they
          are, that an item belongs to them, or what they intend to do. Treat every meeting as one
          you decided to have: meet somewhere public, tell someone where you are going, and do not
          send money, codes or account details in advance.
        </Paragraph>
      </SettingsGroup>

      <SettingsGroup title="What Norfold is not responsible for">
        <Paragraph>
          Reports are what other people chose to write. We do not check them, and we do not confirm
          that an item is really lost, that a found item is the one you lost, or that the person
          claiming an item owns it. A match, a message or a claimed identity is that reader's word,
          not ours.
        </Paragraph>
        <Paragraph>
          To the extent the law allows, Norfold is not responsible for what another reader does or
          says, for a meeting you arrange with them, for an item that is not what it was described
          to be, or for a decision you take because of a report.
        </Paragraph>
        <Paragraph>
          Norfold is also not responsible for indirect loss — such as a lost opportunity or lost
          profit — that follows from using the app. Nothing here limits responsibility that cannot
          lawfully be limited, including for death or personal injury caused by negligence, or for
          fraud. If you are a consumer, these terms do not affect the rights the law gives you.
        </Paragraph>
      </SettingsGroup>
    </SettingsPage>
  );
}

/** Privacy policy. */
export function PrivacyPolicy({ publicView = false }: { publicView?: boolean }) {
  return (
    <SettingsPage
      title="Privacy policy"
      description="What Norfold keeps, where it keeps it, and what you can remove."
      backTo={publicView ? "/" : "/settings"}
      backState={publicView ? { showPublic: true } : undefined}
      backLabel={publicView ? "Back to Norfold" : "Back to Settings"}
    >
      <Paragraph>
        Revised 9 December 2026. Norfold was previously known as FindBack; findbackapp.social
        remains the current service address. This revision adds who runs Norfold, how to reach us,
        crash diagnostics, photos and voice notes, maps, GIF search, link previews, and support
        feedback with its attachments to the flows already described here, and names the map and
        embed providers each one contacts.
      </Paragraph>
      <SettingsGroup title="Who runs Norfold and how to reach us">
        <Paragraph>
          Norfold is run by Sheikh Tawsif Bin Aftab, an independent developer, at
          findbackapp.social. In the app, Settings → Send feedback reaches us; the developer email
          address on our Google Play listing is the other contact channel. Use either for a privacy
          question, an access request or a complaint. This policy covers both the Android app and
          the website.
        </Paragraph>
      </SettingsGroup>
      <SettingsGroup title="What stays on your phone">
        <Paragraph>
          Your settings, appearance and any downloaded text-search resources stay on your device.
          AI Chat conversations are held in memory while the app is open, separately for each
          account, and are gone when you close it. Private messages between people are stored on
          your device so accepted history can be read offline. The list of reports you save is
          kept on this phone too, separately for each account. Clearing app data or changing
          devices can lose private message history if you do not have a current usable backup.
        </Paragraph>
      </SettingsGroup>

      <SettingsGroup title="What Norfold stores on its servers">
        <Paragraph>
          Your account is stored on Norfold's servers. The reports you publish with their photos,
          and the comments people leave, are stored there so that other readers can see them and so
          you can use them on another device. The notifications sent to you are stored there too,
          for your account only. The list of reports you save is stored with your account when you
          are online, so you can open it on another device; it stays with your account, and no other
          reader can see it.
        </Paragraph>
      </SettingsGroup>

      <SettingsGroup title="Support feedback you send">
        <Paragraph>
          When you use Settings → Send feedback, we store the kind you chose, what you wrote, any
          files you attached, and the technical details you switched on. Attached files go to a
          private bucket that only the reviewer of that feedback can open; there is no public link.
          Feedback and its files are deleted with your account, and no aggregate is kept.
        </Paragraph>
      </SettingsGroup>

      <SettingsGroup title="Private messages">
        <Paragraph>
          Norfold uses temporary server delivery to your registered devices and private storage
          for shared images. Delivery copies are removed as devices acknowledge them or they
          expire; this is not a permanent server archive of your conversations. Push notifications
          wake the app without carrying message text. Messages are not end-to-end encrypted.
          The other person may keep copies, screenshots or saved files that Norfold cannot erase.
        </Paragraph>
      </SettingsGroup>

      <SettingsGroup title="Optional chat backup">
        <Paragraph>
          Optional encrypted Google Drive backup is offered in the web and Android apps
          after you choose to connect a separate Google account. That account may differ
          from your Norfold sign-in. Your chat history is encrypted on your device before it
          is uploaded to that Google account, so Google stores bytes it cannot open. The
          backup key is held for your Norfold account and re-issued to your signed-in
          devices so you can restore after reinstalling; Norfold's service can therefore
          decrypt your backup. This is not a zero-knowledge backup. The
          Android app needs Google Play services, and some builds leave backup out. Check
          Backup settings for a successful recent backup before relying on it. Copies
          already saved in your Google account must be managed there.
        </Paragraph>
      </SettingsGroup>

      <SettingsGroup title="What leaves your phone when you use AI chat">
        <Paragraph>
          Only when you write to the assistant: the message you send and the conversation context
          needed to reply go to the provider you chose, which handles them under its own terms.
          Your provider key is kept on this device and is sent only to that provider; Norfold's
          servers do not receive your key or the conversation. Optional on-device text similarity
          runs locally. Searching published reports still queries Norfold's servers. This beta has
          no local generative assistant or photo matcher.
        </Paragraph>
        <Paragraph>
          When you use an answer&apos;s Report action, Norfold receives a fingerprint of that answer,
          the provider and model name when the app still knows them, and the answer text only if you
          choose to include it. The rest of the conversation, your prompt and your key are not sent.
          A moderator can act on the report without seeing the answer text.
        </Paragraph>
      </SettingsGroup>

      <SettingsGroup title="Crash and diagnostic reports">
        <Paragraph>
          The app can send a crash or error report to Sentry, a crash-reporting service we use as a
          processor. Reports carry the error, the app version and build, and the technical context
          needed to reproduce it. They do not carry your account identity, your messages, your
          photos, your location or your provider key: session replay is off and request bodies,
          cookies and headers are dropped, and the app redacts addresses, phone numbers, tokens and
          image data before anything is sent. A report travels over the network, so Sentry's servers
          see the connection's network address. Tracing samples a small share of operations and
          records only timing metadata.
        </Paragraph>
      </SettingsGroup>

      <SettingsGroup title="Photos, files and voice notes">
        <Paragraph>
          Report photos are stored in a private bucket and shown through links the server issues to
          a signed-in reader who can see the report. Photos, videos and voice notes in a comment are
          shown the same way — resolved through your signed-in session. A file you send in a private
          chat is stored in private storage that only the two participants can read, and its link
          expires. Voice notes are audio files kept and played like any other attachment; Norfold
          does not transcribe them. Attachment size limits and accepted file types are enforced by
          the server. Deleting a message or an account does not delete a copy another person already
          saved.
        </Paragraph>
        <Paragraph>
          The microphone is used only while you record a voice note or start dictation. Dictation
          asks your phone&apos;s speech service for an on-device result; audio goes over the network
          only if you allow that, and Norfold keeps neither the dictation audio nor a transcript.
          The camera opens only when you choose to take a photo.
        </Paragraph>
      </SettingsGroup>

      <SettingsGroup title="Maps and place search">
        <Paragraph>
          On Android, the report location picker and viewer draw maps with the Google Maps SDK, so
          Google receives the tile requests, including the area you look at. On the same device,
          small map previews on reports are rendered with MapLibre, which loads its style and tiles
          from OpenFreeMap by default, so OpenFreeMap also receives the area a preview shows. Where
          the native map cannot open, and on the web when no Google Maps key was built in, the map
          falls back to OpenStreetMap raster tiles from tile.openstreetmap.org, whose server likewise
          sees the area requested; on the web with a key built in, the map preview uses Google Maps.
          Searching for a place uses Nominatim, which receives the text you submit. Norfold does not
          read your device's location in the background and does not attach your GPS position to a
          report unless you choose a place yourself. A shared report preview shows the area, never an
          exact location.
        </Paragraph>
      </SettingsGroup>

      <SettingsGroup title="GIF and sticker search">
        <Paragraph>
          Searching for a GIF or sticker sends the search text to KLIPY, our GIF provider, together
          with a stable customer identifier derived from your Norfold account id (or a random
          identifier while you are signed out) so results and content filtering stay consistent.
          KLIPY serves the chosen media from its own addresses. Nothing is sent unless you open the
          GIF or sticker picker and search.
        </Paragraph>
      </SettingsGroup>

      <SettingsGroup title="Link previews">
        <Paragraph>
          When a message or comment contains a link, Norfold's server fetches that page to build a
          short preview (title, description, image), so the site you link to sees our server rather
          than your device, and the link itself is seen by our server and may be cached with the
          preview. Previews are built only for links people choose to post. The preview picture and
          icon may then load from the source site's own image host on your device, so that host sees
          your request; when it cannot load, a copy fetched by our server is shown instead. Two
          previews go further: a YouTube player or thumbnail comes from YouTube's hosts, and a
          Pinterest embed comes from Pinterest's, so those services see your device ask for them.
        </Paragraph>
      </SettingsGroup>

      <SettingsGroup title="Signing in and linked accounts">
        <Paragraph>
          You can sign in with an email address and password, or with Google. With Google, Google
          confirms your identity and receives that you signed in; Norfold stores the email address
          and the Google account identifier that come back, so the same person reaches the same
          account. Passwords are hashed by our authentication service and are never stored in
          readable form.
        </Paragraph>
        <Paragraph>
          Linking Telegram is optional. If you do it, we store the numeric Telegram id, your
          Telegram username, and the phone number Telegram confirms, with the time it was verified.
          The Telegram bot you message handles that exchange under Telegram's terms. Nothing is
          linked unless you start it.
        </Paragraph>
      </SettingsGroup>

      <SettingsGroup title="Notifications">
        <Paragraph>
          If you allow notifications, the app registers a push token with Google's Firebase Cloud
          Messaging so a notification can reach this device. Google sees the token and the delivery.
          A push wake does not carry private message text. Notifications about your reports and
          reactions are stored on Norfold's servers for your account.
        </Paragraph>
      </SettingsGroup>

      <SettingsGroup title="Who processes data for us">
        <Paragraph>
          Norfold's own servers run on Supabase, which stores the account, content and files
          described here. Sentry receives the crash and diagnostic reports above. Google provides
          sign-in, Play services, push delivery, the Android map picker and viewer (and the web map
          preview when a key is configured), and, only if you connect it, Drive backup. OpenFreeMap
          serves the tiles for the small report map previews on Android, OpenStreetMap's tile server
          serves the fallback map, and Nominatim answers place searches. YouTube and Pinterest load
          their own embeds when a preview shows one. KLIPY answers GIF and sticker search. Telegram
          handles an account link you start. The AI provider you choose receives an AI chat request
          you send. Each of them handles that data under its own terms; none of them receives more
          than the flow described in this policy.
        </Paragraph>
      </SettingsGroup>

      <SettingsGroup title="What this policy does not claim">
        <Paragraph>
          Norfold does not encrypt messages end to end, does not attempt to identify you from
          diagnostic data, and does not sell personal data or share it for advertising. The optional
          on-device helpers run on your phone; local encryption and transport protection are not
          end-to-end encryption.
        </Paragraph>
      </SettingsGroup>

      <SettingsGroup title="Who can see your reports">
        <Paragraph>
          Reports are meant to be found by other people, so other Norfold users can see your
          report, its photos and the comments on it when they have access. A shared report link can
          show a limited public preview without an account; it does not reveal contact details or
          exact location. Full details and private actions require sign-in and report access.
          Deleting, hiding or revoking the report also removes its public preview. Do not put
          anything private in a report, a comment or a photo.
        </Paragraph>
      </SettingsGroup>

      <SettingsGroup title="Recovery ratings">
        <Paragraph>
          After a completed recovery, the people involved can rate the return. These ratings
          contribute to reputation; they are not open ratings on arbitrary reports. Older report
          ratings may remain visible as historical data.
        </Paragraph>
      </SettingsGroup>

      <SettingsGroup title="Deleting your data">
        <Paragraph>
          Unconfirmed accounts that have never signed in and hold no content or stored files
          may be removed after 30 days. You can create an account again if that happens.
        </Paragraph>
        <Paragraph>
          You can delete your account from Settings → Account. That removes your account, your
          reports and their photos, comments and reactions. You can also delete your own comments;
          the person who published a report can delete comments on it. Deletion cannot erase
          copies already kept by another person.
        </Paragraph>
        <Paragraph>
          If you cannot sign in, you can{" "}
          <Link to="/delete-account" className="underline">request deletion without signing in</Link>.
          We review it, confirm the request with you, and normally action it within 30 days. If we
          cannot confirm that the account belongs to you, we do not delete it. A request that stays
          unconfirmed for 90 days is closed without deletion. The request record keeps your address
          only while the case is open; when it closes, the address and the reason you typed are
          removed, and the record is deleted after a year.
        </Paragraph>
        <Paragraph>
          Limited safety records are retained after account deletion: reported-content evidence
          for up to 90 days, and appeal, moderation and audit records to preserve case decisions.
          Live account links are removed where possible, but some decision identifiers and the
          text supplied in an appeal remain. Do not include unnecessary personal information in
          an appeal or abuse report. Private support feedback is deleted with your account.
        </Paragraph>
      </SettingsGroup>
    </SettingsPage>
  );
}

/** Community guidelines. */
export function CommunityGuidelines({ publicView = false }: { publicView?: boolean }) {
  return (
    <SettingsPage
      title="Community guidelines"
      description="How to post so that Norfold stays useful for everyone."
      backTo={publicView ? "/" : "/settings"}
      backState={publicView ? { showPublic: true } : undefined}
      backLabel={publicView ? "Back to Norfold" : "Back to Settings"}
    >
      <Paragraph>Revised 3 November 2026. Norfold was previously known as FindBack; findbackapp.social remains the current service address.</Paragraph>
      <SettingsGroup title="Search before you post">
        <Paragraph>
          One clear report per item helps far more than three similar ones. Search first: the item
          may already be listed. If it is, add a comment with what you know — and a photo, if you
          took one — instead of posting a second report.
        </Paragraph>
      </SettingsGroup>

      <SettingsGroup title="Post about your own item">
        <Paragraph>
          Describe what you actually lost or found, and say where and when. If you found something,
          say so plainly — a report that reads like a lost item sends people the wrong way.
        </Paragraph>
        <Paragraph>
          Use photos you took yourself, and check them before you post. Blur anything that shows
          addresses, papers, faces or serial numbers you would rather not publish.
        </Paragraph>
      </SettingsGroup>

      <SettingsGroup title="Be decent to other readers">
        <Paragraph>
          Comment on the item, not on the person. No harassment, no insults, no arguments with
          strangers, and no repeated comments trying to get attention.
        </Paragraph>
        <Paragraph>
          Do not post illegal or harmful content, do not impersonate anyone, and do not use the app
          to identify or confront the owner of an item.
        </Paragraph>
      </SettingsGroup>

      <SettingsGroup title="Using the app">
        <Paragraph>
          Keep it useful: one report per item, honest details, and photos that show the item. If a
          report turns out to be wrong, change its status from your own report so other readers
          know it is settled.
        </Paragraph>
      </SettingsGroup>
    </SettingsPage>
  );
}
