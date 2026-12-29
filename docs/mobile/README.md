# Open NurelCode from a phone

Use the same running project as your terminal. Only the browser bridge needs a connection from your device. Keep the runtime port private.

## Pair over ZeroTier or a trusted local network

1. Connect your phone and the project host to the same ZeroTier network or trusted local network. For access away from home, pair over ZeroTier and keep both devices connected to it. The phone can use Wi-Fi while the host uses Ethernet on the same subnet.
2. In NurelCode, run **/phone** (also **/mobile**). Choose your running project and its network address. ZeroTier appears first when available. Each connected Wi-Fi or Ethernet card with an eligible private IPv4 address gets a choice. Pick the card on your phone’s subnet. To join another Wi-Fi network, connect the card in system settings and reopen **/phone**. A virtual machine may see only Ethernet even when its host uses Wi-Fi. If the project has no host, run `nurelcode host start` in the project first.
3. Scan the QR with your phone camera within two minutes. The full-screen QR fits 45 columns by 24 rows. In smaller windows, enlarge the terminal or press **c** to copy the private link. A local preview at `127.0.0.1` stays on the host and cannot be scanned from another device. Open it in the browser you plan to keep using.
4. Compare all six digits. Press **a** in NurelCode to approve a match. If they differ or you didn't scan, press **s** to cancel. Anyone you approve can read chats, see captures and direct Main.

Press **Esc** to keep working. Reopen **/phone** to see the pairing or press **s** there to disconnect. To change projects or devices, stop sharing and pair again. Use the session picker on your phone to change chats within a project. One browser can reconnect for up to eight hours while the terminal and host stay running. Closing the terminal ends access. Disconnecting cannot erase content already displayed or cancel work Main has accepted.

**LAN pairing uses unencrypted HTTP.** Only use it on a network you trust. Avoid guest or public Wi-Fi. Use ZeroTier or private HTTPS for sensitive work. The paired browser can read chats and direct Main.

On Windows, `/phone` checks Windows network adapters from WSL 2. When WSL uses NAT, select the Windows address. The temporary listener accepts connections from the selected subnet and forwards only to the local pairing page. If Windows blocks the connection, check private-network access and WSL localhost forwarding. See [Windows setup](../guide/windows.md).

Opening the menu starts no listener. Once selected, the bridge listens on that IPv4 address and accepts peers in its subnet. NurelCode never joins networks, changes firewall rules or switches interfaces automatically. If the QR opens a page that cannot connect, check that both devices share a subnet and that Wi-Fi client isolation and firewall settings permit the connection.

## Troubleshooting pairing

Run `nurelcode help phone` for the controls. If your phone has no ZeroTier connection, press **n** in **/phone** to choose a trusted LAN. This ends the previous invitation or connection and refreshes the available networks. Select the project again, then scan the new QR. Local preview only offers a link for a browser on the host.

Keep **/phone** open while scanning. In taller terminals the host and port appear above the QR. Press **r** for a new invitation on the same project and network. This closes the previous bridge and invalidates the old link. Press **n** to change the project or address. Reloading midway through approval in the same browser can recover the matching digits while the invitation is valid.

| Terminal status | What to check |
|---|---|
| No page request | In the phone browser, enter `http://HOST:PORT/` using the displayed address. Opening the pairing form confirms connectivity. If it fails, check Wi-Fi isolation, local network permissions and firewall rules. |
| Outside subnet | The browser reached the bridge via a different network. Press **n** and choose the matching interface. |
| Page requested | A browser requested the page. If no digits appear, open a fresh invitation in the intended browser and allow cookies and JavaScript. |
| Six digits | Compare them with the phone before approving. |

The plain host address cannot grant access. Use the QR or copied invitation to pair. Keep the private link out of messages and logs.

## Chat and progress

Chat opens first and prioritizes active sessions. Mission groups the selected session’s recent tasks by status and lists other active chats. Send a message to start a conversation, or use **＋** for a fresh one. Tap the magnifying glass to search chats on a phone. Wide screens keep the list in the sidebar. Enter starts a new line and Ctrl+Enter or Cmd+Enter sends.

Gallery groups related captures within a task and review. Use the arrows inside a group to compare versions, or choose **Show all captures**. Search applies to all captures before grouping.

Chat streams Main’s visible reply as it is written. Mission refreshes on activity. The bridge shares one host event connection across tabs, keeps the current partial reply for 15 seconds after disconnect, and reconciles with saved messages on reconnect. After a longer interruption you may have to wait for the final saved answer. If streaming is unavailable the browser checks for updates automatically. A reconnect never resends a message.

Expand the status beside Main to inspect the last eight tool calls. The average output rate uses reported output tokens and elapsed time on completed model steps. Waiting for the model counts toward that time. Answer permission requests and questions in the terminal. If delivery is uncertain, check the conversation before sending again.

## Dictate and hear replies

In Chat, tap the **microphone beside Send** on a secure connection to add each phrase to your editable draft. Tap **Auto-send** before starting the mic to opt into hands-free conversation. Use **Dictate** and **Finish** to add speech to your editable draft. **Speak summary** plays a short answer from Main after you send. It starts off. Direct microphone access needs loopback or private HTTPS. An HTTP pairing can use **Choose audio** instead. See [Talk to Main](voice.md) for controls, privacy and Connect requirements.

## Connect over SSH

On the device running your browser, forward a local port to the project machine. On a phone, an SSH app with local port forwarding works too.

```sh
ssh -L 127.0.0.1:8040:127.0.0.1:8040 user@project-host
cd ~/code/project
nurelcode host start
nurelcode host web --port 8040
```

Open **http://127.0.0.1:8040/** on that device. Paste the one-time code printed by the last command. Keep the connection and command open. To use the browser on the project machine itself, skip SSH.

## Connect through a private HTTPS gateway

For a phone without an SSH client, use a dedicated private HTTPS origin reachable over your VPN. On the project machine, run the following in the project.

```sh
nurelcode host start
nurelcode host web --port 8040 --origin https://studio.example.internal
```

Replace the example origin with your actual HTTPS origin, including any nonstandard port. Configure the private proxy on that machine to send the whole origin to `http://127.0.0.1:8040`, preserving Host, Origin, cookies, Range and the request path. Disable caching, request-body logging and automatic POST retries. Keep other apps off this origin. Open the HTTPS address in your browser and enter the terminal code. The bridge only listens on loopback.

## Work from your browser

- **Mission** shows the project goal, assessed criteria, Main and delegated tasks for your selected session. See active tools as updates arrive, who is reviewing a task and why work is waiting. **Ask Main** adds the selected task to your draft. The goal belongs to the project. Switch sessions using the menu at the top.
- **Chat** shows up to 40 visible messages. Long tool runs can limit earlier history. A label marks shortened text or partial totals. Expand Main’s status for recent tools and reported context. Use **＋** to start a chat, or send an instruction to the selected Main. After an interruption, check the transcript before you decide to send again. The client retries reads and never automatically resends a prompt. Copy a draft before closing the page.
- **Gallery** searches saved NurelCode captures across the project. Filter for **Needs attention** to find warnings and open findings. Open a tile to inspect frames, play a retained clip or add a frame reference to a draft with **Discuss with Main**. **Compare** shows the first frames of adjacent captures of the same view. Tap either for the full image. Review labels describe the recorded take. They do not validate later edits to files.
- Use the terminal for approvals, agent configuration and full history. A sleeping browser can reconnect while the host keeps working.

Anyone paired can read project conversations and captures and instruct Main with your permissions. For `host web`, keep the code private. It works once for ten minutes. The session cookie expires after eight hours. The lock button disconnects the browser. Ctrl+C in the terminal ends browser access without stopping the project. If the network is down during logout, use Ctrl+C to ensure revocation. Restart the bridge for a new pairing.

## Check the interaction model

Run TLC from this directory with `java -cp /path/to/tla2tools.jar tlc2.TLC -config Mobile.cfg Mobile.tla`. The finite model covers invitation claim, approval, expiry, navigation, lock, link changes, out-of-order responses, uncertain delivery and late acknowledgements after another send. The implementation tests in `packages/workflow/test/mobile.test.js` exercise the HTTP boundary and a phone-sized Chromium session.
