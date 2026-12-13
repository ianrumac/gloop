/**
 * The stock shell, embedded as text so it travels inside a compiled
 * `astral-server` as well as a checkout.
 */
import App from "../ui/App.hypen" with { type: "text" };
import Message from "../ui/Message.hypen" with { type: "text" };
import Composer from "../ui/Composer.hypen" with { type: "text" };
import Sidebar from "../ui/Sidebar.hypen" with { type: "text" };
import Chat from "../ui/Chat.hypen" with { type: "text" };
import Canvas from "../ui/Canvas.hypen" with { type: "text" };
import Settings from "../ui/Settings.hypen" with { type: "text" };
import Voice from "../ui/Voice.hypen" with { type: "text" };

export const SEED_SHELL: Record<"App" | "Sidebar" | "Chat" | "Message" | "Composer" | "Canvas" | "Voice" | "Settings", string> = { App, Sidebar, Chat, Message, Composer, Canvas, Voice, Settings };
