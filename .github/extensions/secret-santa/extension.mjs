import { createServer } from "node:http";
import manifest from "./extension.json" with { type: "json" };
import data from "../../../docs/data.json" with { type: "json" };
import { CanvasError, createCanvas, joinSession } from "@microsoft/copilot-sdk/extension";

const servers = new Map();
const [declaration] = manifest.canvases;

function normalizeName(value) {
    return value.normalize("NFKC").toLowerCase().replace(/[^a-z0-9]/g, "");
}

const participantsByName = new Map();
for (const participant of data.participants) {
    for (const name of [participant.name, ...participant.aliases]) {
        const key = normalizeName(name);
        const existing = participantsByName.get(key);
        if (existing && existing !== participant) {
            throw new Error(`Duplicate Secret Santa lookup name: ${name}`);
        }
        participantsByName.set(key, participant);
    }
}

const profilesByName = new Map(
    Object.entries(data.profiles).map(([name, profile]) => [normalizeName(name), profile]),
);

function lookupAssignment(name) {
    const participant = participantsByName.get(normalizeName(name));
    if (!participant) {
        return null;
    }

    return {
        person: participant.name,
        recipient: participant.recipient,
        profile: profilesByName.get(normalizeName(participant.recipient)) ?? null,
    };
}

class RequestError extends Error {
    constructor(statusCode, message) {
        super(message);
        this.statusCode = statusCode;
    }
}

async function readJsonBody(request) {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
        size += chunk.length;
        if (size > 8192) {
            throw new RequestError(413, "Request body is too large.");
        }
        chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function sendJson(response, statusCode, value) {
    response.writeHead(statusCode, {
        "Cache-Control": "no-store",
        "Content-Type": "application/json; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
    });
    response.end(JSON.stringify(value));
}

function renderHtml() {
    return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="theme-color" content="var(--background-color-default, #ffffff)">
    <title>Secret Santa</title>
    <style>
      :root { --status-bar-color: var(--background-color-default, #ffffff); }
      body {
        margin: 0;
        padding: 1.5rem;
        background: var(--background-color-default, #ffffff);
        color: var(--text-color-default, #1f2328);
        font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
        font-size: var(--text-body-medium, 14px);
        line-height: var(--leading-body-medium, 20px);
      }
      main { max-width: 42rem; margin: 0 auto; }
      h1, h2 { line-height: 1.25; }
      h1 { font-size: 1.6rem; }
      h2 { margin-bottom: 0.25rem; }
      .muted, .privacy { color: var(--text-color-muted, #656d76); }
      form { display: flex; flex-wrap: wrap; gap: 0.5rem; margin: 1.25rem 0 0.5rem; }
      input, button {
        min-height: 2.5rem;
        border: 1px solid var(--border-color-default, #d1d9e0);
        border-radius: 0.375rem;
        font: inherit;
      }
      input {
        flex: 1 1 14rem;
        padding: 0.4rem 0.65rem;
        background: var(--background-color-default, #ffffff);
        color: inherit;
      }
      button {
        padding: 0.4rem 0.9rem;
        background: var(--true-color-blue, #0969da);
        color: var(--color-white, #ffffff);
        cursor: pointer;
      }
      button:disabled { cursor: wait; opacity: 0.7; }
      :focus-visible { outline: 2px solid var(--color-focus-outline, #0969da); outline-offset: 2px; }
      .privacy { font-size: 0.875rem; }
      #error { color: var(--true-color-red, #cf222e); }
      #result { margin-top: 1.5rem; }
      .profile { margin-top: 1rem; }
      dl { display: grid; grid-template-columns: minmax(9rem, 0.7fr) 1.5fr; gap: 0.75rem 1rem; }
      dt { font-weight: 600; }
      dd { margin: 0; overflow-wrap: anywhere; }
      .notice {
        padding: 0.75rem 1rem;
        border-left: 3px solid var(--true-color-orange, #bf8700);
        background: var(--background-color-default, #ffffff);
      }
      @media (max-width: 32rem) {
        body { padding: 1rem; }
        dl { grid-template-columns: 1fr; gap: 0.25rem; }
        dd { margin-bottom: 0.75rem; }
      }
    </style>
  </head>
  <body>
    <main>
      <h1>Secret Santa</h1>
      <p>Enter your name to see who you pulled and the gift preferences they shared.</p>
      <form id="lookup-form">
        <label for="name" hidden>Your name</label>
        <input id="name" name="name" autocomplete="name" placeholder="Your name" required>
        <button type="submit">See my person</button>
      </form>
      <p class="privacy">Name lookup does not verify identity. Please keep this canvas within your Secret Santa group.</p>
      <p id="error" role="alert"></p>
      <section id="result" aria-live="polite"></section>
    </main>
    <script>
      const form = document.querySelector("#lookup-form");
      const nameInput = document.querySelector("#name");
      const button = form.querySelector("button");
      const error = document.querySelector("#error");
      const result = document.querySelector("#result");
      const details = [
        ["Allergies and dietary notes", "allergies"],
        ["Favorite color", "favoriteColor"],
        ["Favorite candy", "favoriteCandy"],
        ["Favorite salty snack", "favoriteSaltySnack"],
        ["Please avoid", "doNotWant"],
        ["Favorite drink", "favoriteDrink"],
        ["Favorite stores", "favoriteStores"],
        ["Gift preferences", "giftPreferences"],
      ];

      function addText(parent, tag, text) {
        const element = document.createElement(tag);
        element.textContent = text;
        parent.append(element);
        return element;
      }

      function showAssignment(assignment) {
        result.replaceChildren();
        const heading = document.createElement("h2");
        heading.textContent = "Your Secret Santa person";
        result.append(heading);
        addText(result, "p", assignment.recipient);

        if (!assignment.profile) {
          const notice = document.createElement("p");
          notice.className = "notice";
          notice.textContent = "No form response was included for this person, so their preferences are unavailable. Please check with the organizer rather than guessing.";
          result.append(notice);
          return;
        }

        const profile = document.createElement("div");
        profile.className = "profile";
        addText(profile, "p", "Preferences shared in the form:");
        const list = document.createElement("dl");
        for (const [label, key] of details) {
          addText(list, "dt", label);
          addText(list, "dd", assignment.profile[key]);
        }
        profile.append(list);
        result.append(profile);
      }

      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        error.textContent = "";
        result.replaceChildren();
        button.disabled = true;
        try {
          const response = await fetch("/lookup", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: nameInput.value }),
          });
          const payload = await response.json();
          if (!response.ok) {
            error.textContent = payload.error;
            return;
          }
          showAssignment(payload);
        } catch {
          error.textContent = "The lookup could not be completed. Please try again.";
        } finally {
          button.disabled = false;
        }
      });
    </script>
  </body>
</html>`;
}

async function startServer() {
    const server = createServer((request, response) => {
        response.setHeader("Referrer-Policy", "no-referrer");
        response.setHeader("X-Content-Type-Options", "nosniff");
        response.setHeader(
            "Content-Security-Policy",
            "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; base-uri 'none'",
        );

        void (async () => {
            const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
            if (request.method === "GET" && pathname === "/") {
                response.writeHead(200, {
                    "Cache-Control": "no-store",
                    "Content-Type": "text/html; charset=utf-8",
                });
                response.end(renderHtml());
                return;
            }

            if (request.method !== "POST" || pathname !== "/lookup") {
                sendJson(response, 404, { error: "Not found." });
                return;
            }

            if (!request.headers["content-type"]?.startsWith("application/json")) {
                sendJson(response, 415, { error: "Send a JSON request." });
                return;
            }

            try {
                const body = await readJsonBody(request);
                if (!body || typeof body.name !== "string" || !body.name.trim()) {
                    sendJson(response, 400, { error: "Enter your name to look up your assignment." });
                    return;
                }

                const assignment = lookupAssignment(body.name);
                if (!assignment) {
                    sendJson(response, 404, { error: "That name was not found. Try the name used for the Secret Santa draw." });
                    return;
                }
                sendJson(response, 200, assignment);
            } catch (error) {
                if (error instanceof RequestError) {
                    sendJson(response, error.statusCode, { error: error.message });
                    return;
                }
                if (error instanceof SyntaxError) {
                    sendJson(response, 400, { error: "The lookup request was not valid JSON." });
                    return;
                }
                throw error;
            }
        })().catch((error) => {
            session.log(`Secret Santa canvas request failed: ${error.message}`, { level: "error" });
            if (!response.headersSent) {
                sendJson(response, 500, { error: "The lookup service encountered an error." });
            } else {
                response.destroy(error);
            }
        });
    });

    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });

    const address = server.address();
    if (!address || typeof address === "string") {
        server.close();
        throw new Error("The Secret Santa canvas server did not bind to a TCP port.");
    }
    return { server, url: `http://127.0.0.1:${address.port}/` };
}

const actionHandlers = {
    lookup_assignment: async ({ input }) => {
        const assignment = lookupAssignment(input.name);
        if (!assignment) {
            throw new CanvasError(
                "participant_not_found",
                "That name was not found. Try the name used for the Secret Santa draw.",
            );
        }
        return assignment;
    },
};

const session = await joinSession({
    canvases: {
        definitions: [
            createCanvas({
                ...declaration,
                actions: declaration.actions?.map((action) => ({
                    ...action,
                    handler: actionHandlers[action.name],
                })),
                open: async ({ instanceId }) => {
                    let entry = servers.get(instanceId);
                    if (!entry) {
                        entry = await startServer();
                        servers.set(instanceId, entry);
                    }
                    return { title: "Secret Santa", url: entry.url };
                },
                onClose: async ({ instanceId }) => {
                    const entry = servers.get(instanceId);
                    if (entry) {
                        servers.delete(instanceId);
                        await new Promise((resolve, reject) => {
                            entry.server.close((error) => error ? reject(error) : resolve());
                        });
                    }
                },
            }),
        ],
    },
});
