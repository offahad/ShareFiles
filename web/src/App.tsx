import { SendPage } from "./pages/SendPage";
import { ReceivePage } from "./pages/ReceivePage";

// Minimal router: /r/<room_id> is the receiver page; everything else is the sender page.
const ROOM_PATH = /^\/r\/([0-9a-f]{32})\/?$/;

export function App() {
  const match = ROOM_PATH.exec(window.location.pathname);
  return match ? <ReceivePage roomId={match[1]} /> : <SendPage />;
}
