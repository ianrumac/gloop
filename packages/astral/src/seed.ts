/**
 * The stock shell, embedded as text so it travels inside a compiled
 * `astral-server` as well as a checkout.
 */
import App from "../ui/App.hypen" with { type: "text" };
import Message from "../ui/Message.hypen" with { type: "text" };
import Composer from "../ui/Composer.hypen" with { type: "text" };

export const SEED_SHELL: Record<"App" | "Message" | "Composer", string> = { App, Message, Composer };
