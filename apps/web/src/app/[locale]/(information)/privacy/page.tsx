export const metadata = { alternates:{canonical:"/privacy"}, title: "Freddai privacy policy", description: "How the Freddai companion, desktop app, relay, and support handle your information." };

export default function Privacy() {
  return <>
    <h1>Freddai privacy policy</h1>
    <p>Effective December 1, 2026. Denis Duvauchelle provides Freddai and its companion for iPhone and iPad. This policy explains what happens to information when you use the app or contact support.</p>
    <h2>Optional website analytics</h2>
    <p>When available, Google Analytics stays off until you enable it in the footer. If enabled, Google receives page views and download clicks and uses cookies to distinguish visits. You can turn it off in the footer and clear existing cookies in your browser. This choice is stored on this browser.</p>
    <h2>Your workspace and connected services</h2>
    <p>Your Mac hosts your workspace, including project details, conversations, attachments, and agent activity. A device you approve can read workspace content and send instructions to your Mac. The companion stores pairing credentials in the device Keychain. Drafts can remain on the device between sessions.</p>
    <p>When you use an AI agent or connected service, the configured provider receives the prompts, files, or other information needed for the action you request. Voice features may send audio to the configured speech provider. Each provider applies its own privacy and retention policies.</p>
    <h2>Remote access and notifications</h2>
    <p>When you use the internet relay, your Mac and companion encrypt workspace messages before sending them. The relay handles identifiers, network connection information, message sizes, and timing to route traffic. Its mailbox keeps encrypted messages temporarily in memory. Messages expire after two minutes.</p>
    <p>If you enable push notifications, the relay and Apple process a device token and notification information to deliver alerts. The relay receives the event type and a thread identifier. Notification alerts use preset text.</p>
    <h2>Your choices and privacy requests</h2>
    <p>You can revoke a paired device on your Mac, disable notifications in device settings, and disconnect providers you no longer use. Revoking a device ends its access to the Mac. Copies already held by a provider are subject to that provider’s controls.</p>
    <p>If you contact support, Denis receives your email address and the details you send to address your request. For questions about access, correction, or deletion of information held by support, email <a className="text-link" href="mailto:desduvauchelle@gmail.com">desduvauchelle@gmail.com</a>. Please leave out passwords, pairing codes, and private conversation logs.</p>
  </>;
}
