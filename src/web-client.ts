/** Поток первого вопроса и вопрос исполнителя. Текст реплики в скрипт не подставляется. */
export function sessionScript(sessionId: string, needsOpening: boolean, voiceLabel = "Персонаж", voiceLetter = "П"): string {
  return `<script>
    const voiceLabel = ${JSON.stringify(voiceLabel)};
    const voiceLetter = ${JSON.stringify(voiceLetter)};
    const openingBox = document.getElementById("opening");
    const live = document.getElementById("live");
    const form = document.getElementById("ask");
    const field = form.querySelector("textarea");
    const openingUrl = ${JSON.stringify(`/sessions/${encodeURIComponent(sessionId)}/opening`)};
    let asking = false;
    const thinking = document.createElement("div");
    thinking.setAttribute("role", "status");
    thinking.textContent = voiceLabel + " думает";
    thinking.hidden = true;
    openingBox.before(thinking);
    let thinkingWait = 0;
    function holdThinking() {
      thinkingWait += 1;
      thinking.hidden = false;
      let released = false;
      return function releaseThinking() {
        if (released) return;
        released = true;
        thinkingWait -= 1;
        thinking.hidden = thinkingWait === 0;
      };
    }
    function unansweredShown(list, text) {
      const items = list.children;
      for (let i = items.length - 1; i >= 0; i--) {
        const kind = items[i].getAttribute("data-kind");
        if (kind === "ответ") return false;
        if (kind === "вопрос") continue;
        if (kind === "реплика") {
          const bubble = items[i].querySelector(".bubble");
          return bubble !== null && bubble.textContent === "Исполнитель " + text;
        }
      }
      return false;
    }
    function remember(who, text, kind) {
      if (!text) return;
      let list = document.getElementById("transcript");
      if (kind === "реплика" && list && unansweredShown(list, text)) return;
      const empty = document.getElementById("empty-transcript");
      if (empty) empty.remove();
      if (!list) {
        list = document.createElement("ol");
        list.id = "transcript";
        openingBox.before(list);
      }
      const item = document.createElement("li");
      item.className = "message" + (who === "Исполнитель" ? " mine" : "");
      item.setAttribute("data-kind", kind);
      const avatar = document.createElement("span");
      avatar.className = "avatar";
      avatar.setAttribute("aria-hidden", "true");
      avatar.textContent = who === "Исполнитель" ? "И" : voiceLetter;
      const bubble = document.createElement("div");
      bubble.className = "bubble";
      const name = document.createElement("span");
      name.className = "who";
      name.textContent = who;
      bubble.append(name, document.createTextNode(" " + text));
      item.append(avatar, bubble);
      list.append(item);
      return item;
    }
    function consume(buffer, onEvent) {
      const parts = buffer.split("\\n\\n");
      const rest = parts.pop() ?? "";
      for (const part of parts) {
        if (!part.trim()) continue;
        let name = "message";
        const data = [];
        for (const line of part.split("\\n")) {
          if (line.startsWith("event:")) name = line.slice(6).trim();
          else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
        }
        onEvent(name, data.join("\\n"));
      }
      return rest;
    }
    ${
      needsOpening
        ? `function showOpeningFailure(text) {
      openingBox.className = "error-box";
      openingBox.textContent = "";
      const pattern = /страниц[еу] ключей/g;
      let last = 0;
      for (const match of text.matchAll(pattern)) {
        const index = match.index ?? 0;
        if (index > last) openingBox.append(document.createTextNode(text.slice(last, index)));
        const link = document.createElement("a");
        link.href = "/keys";
        link.textContent = match[0];
        openingBox.append(link);
        last = index + match[0].length;
      }
      if (last < text.length) openingBox.append(document.createTextNode(text.slice(last)));
    }
    async function openFirst() {
      const releaseOpening = holdThinking();
      try {
        const response = await fetch(openingUrl, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", accept: "text/event-stream" },
        });
        if (!response.ok) {
          showOpeningFailure("Первый вопрос не открылся.");
          return;
        }
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let pending = "";
        let openingFailed = false;
        while (true) {
          const step = await reader.read();
          if (step.done) break;
          pending += decoder.decode(step.value, { stream: true });
          pending = consume(pending, (name, data) => {
            if (name === "failure") {
              releaseOpening();
              openingFailed = true;
              showOpeningFailure(data);
            } else if (name === "message") {
              releaseOpening();
              openingBox.append(document.createTextNode(data));
            }
          });
        }
        if (openingFailed) return;
        const spoken = openingBox.textContent;
        openingBox.textContent = "";
        remember(voiceLabel, spoken, "вопрос");
      } catch {
        if (!openingBox.textContent) showOpeningFailure("Первый вопрос не открылся.");
      } finally {
        releaseOpening();
      }
    }
    openFirst();`
        : ""
    }
    async function refreshTranscript() {
      try {
        const response = await fetch(window.location.pathname, { headers: { accept: "text/html" } });
        if (!response.ok) return false;
        const doc = new DOMParser().parseFromString(await response.text(), "text/html");
        const fresh = doc.getElementById("transcript") ?? doc.getElementById("empty-transcript");
        const current = document.getElementById("transcript") ?? document.getElementById("empty-transcript");
        if (!fresh || !current) return false;
        current.replaceWith(document.importNode(fresh, true));
        return true;
      } catch {
        return false;
      }
    }
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (asking) return;
      const typed = field.value;
      const text = typed.trim();
      if (!text) return;
      asking = true;
      const body = new URLSearchParams(new FormData(form));
      const optimistic = remember("Исполнитель", text, "реплика");
      field.value = "";
      live.textContent = "";
      const releaseReply = holdThinking();
      function putBack() {
        if (field.value === "") {
          field.value = typed;
          return;
        }
        if (field.value === typed || field.value.startsWith(typed + "\\n")) return;
        field.value = typed + "\\n" + field.value;
      }
      function restore() {
        if (optimistic) optimistic.remove();
        putBack();
      }
      function lineShown() {
        const list = document.getElementById("transcript");
        if (!list) return false;
        const items = list.children;
        for (let i = items.length - 1; i >= 0; i--) {
          if (items[i].getAttribute("data-kind") !== "реплика") continue;
          const bubble = items[i].querySelector(".bubble");
          if (bubble && bubble.textContent === "Исполнитель " + text) return true;
        }
        return false;
      }
      async function reconcile() {
        const refreshed = await refreshTranscript();
        if (!refreshed) return "unknown";
        return lineShown() ? "kept" : "absent";
      }
      let heard = false;
      fetch(form.action, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "text/event-stream" },
        body,
      }).then(async (response) => {
        if (!response.ok) {
          restore();
          live.textContent = "Ход не принят: ответ сервера " + response.status + ".";
          return;
        }
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let pending = "";
        let failed = false;
        while (true) {
          const step = await reader.read();
          if (step.done) break;
          pending += decoder.decode(step.value, { stream: true });
          pending = consume(pending, (name, data) => {
            if (name === "failure") {
              failed = true;
              heard = true;
              releaseReply();
              live.textContent = data;
            } else if (name === "message") {
              heard = true;
              releaseReply();
              live.append(document.createTextNode(data));
            }
          });
        }
        if (!heard) {
          const state = await reconcile();
          if (state === "kept") return;
          if (state === "absent") {
            restore();
            live.textContent = "Ход не принят.";
            return;
          }
          live.textContent = "Связь с установкой прервалась.";
          return;
        }
        if (!failed) {
          live.textContent = "";
        }
        await refreshTranscript();
      }).catch(async () => {
        if (heard) {
          live.textContent = "Связь с установкой прервалась.";
          await refreshTranscript();
          return;
        }
        const state = await reconcile();
        if (state === "kept") {
          live.textContent = "Связь с установкой прервалась. Реплика сохранена.";
          return;
        }
        if (state === "absent") {
          restore();
          live.textContent = "Ход не принят: связь с установкой прервалась.";
          return;
        }
        live.textContent = "Связь с установкой прервалась.";
      }).finally(() => {
        releaseReply();
        asking = false;
      });
    });
  </script>`;
}

/** Ход сборки черновика. Текст модели в страницу не подставляется. */
export function draftScript(): string {
  return `<script>
    const draftForm = document.getElementById("draft");
    const draftRun = document.getElementById("draft-run");
    const draftStatus = document.getElementById("draft-status");
    const draftCount = document.getElementById("draft-count");
    const draftError = document.getElementById("draft-error");
    const draftButton = draftForm.querySelector("button");
    const steps = Array.from(document.querySelectorAll("#draft-steps li"));
    function mark(name) {
      let before = true;
      for (const step of steps) {
        step.classList.remove("current", "done", "bad");
        if (step.dataset.step === name) {
          step.classList.add("current");
          before = false;
        } else if (before) step.classList.add("done");
      }
    }
    function showFailure(text) {
      const current = steps.find((step) => step.classList.contains("current"));
      if (current) current.classList.add("bad");
      draftError.hidden = false;
      draftError.textContent = text;
      draftButton.disabled = false;
    }
    function takeEvents(buffer, onEvent) {
      const parts = buffer.split("\\n\\n");
      const rest = parts.pop() ?? "";
      for (const part of parts) {
        if (!part.trim()) continue;
        let name = "message";
        const data = [];
        for (const line of part.split("\\n")) {
          if (line.startsWith("event:")) name = line.slice(6).trim();
          else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
        }
        onEvent(name, data.join("\\n"));
      }
      return rest;
    }
    draftForm.addEventListener("submit", (event) => {
      event.preventDefault();
      draftButton.disabled = true;
      draftRun.hidden = false;
      draftError.hidden = true;
      draftError.textContent = "";
      draftCount.hidden = true;
      draftCount.textContent = "";
      mark("pack");
      draftStatus.textContent = "Отправляю тексты слоёв.";
      const body = new URLSearchParams(new FormData(draftForm));
      fetch(draftForm.action, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "text/event-stream" },
        body,
      }).then(async (response) => {
        if (!response.body) throw new Error("empty");
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let pending = "";
        while (true) {
          const step = await reader.read();
          if (step.done) break;
          pending += decoder.decode(step.value, { stream: true });
          pending = takeEvents(pending, (name, data) => {
            if (name === "status" && data.includes("Жду ответ")) {
              mark("wait");
              draftStatus.textContent = data;
            } else if (name === "progress") {
              mark("read");
              draftStatus.textContent = "Ответ идёт.";
              draftCount.hidden = false;
              draftCount.textContent = data;
            } else if (name === "failure") showFailure(data);
            else if (name === "page") {
              document.open();
              document.write(data);
              document.close();
            }
          });
        }
      }).catch(() => {
        showFailure("Страница не дождалась ответа. Соединение оборвалось. Черновик не собран, досье не изменилось.");
      });
    });
  </script>`;
}
