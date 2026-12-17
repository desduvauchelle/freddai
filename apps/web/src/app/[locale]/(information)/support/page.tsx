export const metadata = { alternates:{canonical:"/support"}, title: "Freddai support", description: "Get help pairing your iPhone or iPad, reconnecting to your Mac, or reporting a problem." };

export default function Support() {
  return <>
    <h1>Freddai support</h1>
    <p>For help with Freddai, email Denis Duvauchelle at <a className="text-link" href="mailto:desduvauchelle@gmail.com">desduvauchelle@gmail.com</a>. Include your device model, app version, what you tried, and what appeared on screen. Remove private project content from screenshots.</p>
    <h2>How do I connect my iPhone or iPad?</h2>
    <p>Open Freddai on your Mac and connect both devices to the same local network. In Mac Settings, open Devices &amp; satellite and choose Pair device. On your iPhone or iPad, enter the device name, Mac setup information, and fresh pairing code. Approve the request on your Mac.</p>
    <h2>Why did my companion disconnect?</h2>
    <p>Check that your Mac is awake, online, and running Freddai. Try connecting on the same Wi-Fi network first. If that works but cellular access fails, check the relay settings on your Mac. Keep pairing codes and credentials private when requesting help.</p>
    <h2>How do I remove a device?</h2>
    <p>Open the paired-device list in Freddai settings on your Mac and revoke the device. You can pair it again later.</p>
  </>;
}
