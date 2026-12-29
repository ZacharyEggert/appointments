(() => {
  function mount(root) {
    const lifecycle = new AbortController();
    let slotRequest;
    let services = [];
    let selectedSlot;
    let bookingPending = false;
    const serviceInput = root.querySelector("[data-appt-service]");
    const dateInput = root.querySelector("[data-appt-date]");
    const description = root.querySelector("[data-appt-description]");
    const price = root.querySelector("[data-appt-price]");
    const name = root.querySelector("[data-appt-name]");
    const zone = root.querySelector("[data-appt-timezone]");
    const status = root.querySelector("[data-appt-status]");
    const slots = root.querySelector("[data-appt-slots]");
    const form = root.querySelector("[data-appt-booking]");
    const questions = root.querySelector("[data-appt-questions]");
    const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

    // Keep requests on the storefront origin.
    // Logged-in customers: Liquid sets data-customer-*; Guests leave them empty.
    for (const field of ["name", "email"])
      form.elements[field].value =
        root.dataset[`customer${field[0].toUpperCase()}${field.slice(1)}`] ||
        "";
    const proxyPath = root.dataset.proxy || "/apps/appointments";

    async function get(path, query, signal, body) {
      const proxy = new URL(
        proxyPath.replace(/\/+$/, "") + "/",
        location.origin,
      );
      if (proxy.origin !== location.origin || !proxyPath.startsWith("/"))
        throw new Error("Invalid app proxy path");
      const url = new URL(path, proxy);
      url.search = new URLSearchParams(query).toString();
      const response = await fetch(url, {
        signal,
        method: body ? "POST" : "GET",
        headers: {
          Accept: "application/json",
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        cache: "no-store",
      });
      if (body && response.status === 409) return { status: "slot-taken" };
      if (!response.ok) throw new Error("Booking unavailable");
      return response.json();
    }

    // Runs only when the Service changes, so a new date keeps typed answers.
    function askQuestions() {
      const service = services.find(
        (item) => item.handle === serviceInput.value,
      );
      questions.replaceChildren(
        ...(service?.questions || []).map(
          ({ id, type, label, required, options }) => {
            const row = document.createElement("div");
            row.className = `appt-widget__wide appt-widget__${type}`;
            const caption = document.createElement("label");
            const input = document.createElement(options ? "select" : "input");
            if (options)
              input.append(
                new Option("Choose an option", ""),
                ...options.map((option) => new Option(option, option)),
              );
            else input.type = type;
            // The Service input's ID is unique per block.
            input.id = caption.htmlFor = `${serviceInput.id}-${id}`;
            caption.textContent = label + (required ? "" : " (optional)");
            input.dataset.question = id;
            input.maxLength = 255;
            input.required = required;
            // The server rejects blank required answers.
            if (required) input.pattern = ".*\\S.*";
            row.append(caption, input);
            return row;
          },
        ),
      );
    }

    async function loadSlots() {
      if (bookingPending) return;
      slotRequest?.abort();
      selectedSlot = undefined;
      form.hidden = true;
      slots.replaceChildren();
      zone.textContent = "";
      const service = services.find(
        (item) => item.handle === serviceInput.value,
      );
      dateInput.disabled = !service;
      description.textContent = service?.description || "";
      description.hidden = !description.textContent;
      // Meta line: "60 min · $40, paid in store".
      price.textContent = [
        service?.durationMinutes && service.durationMinutes + " min",
        service?.priceNote,
      ]
        .filter(Boolean)
        .join(" · ");
      price.hidden = !price.textContent;
      if (!service || !dateInput.value) {
        status.textContent = service
          ? "Choose a date to see available times."
          : "Choose a Service and a date to see available times.";
        return;
      }
      const selectedDate = dateInput.value;
      const day = Date.parse(selectedDate + "T00:00:00Z");
      if (!Number.isFinite(day)) return;
      slotRequest = new AbortController();
      const { signal } = slotRequest;
      status.textContent = "Loading available times…";
      try {
        // Cover the selected day in every IANA zone, plus a full-day Slot end.
        // Filter by the proxy's display timezone, never the browser's date.
        const result = await get(
          "slots",
          {
            service: service.handle,
            from: new Date(day - 86400000).toISOString(),
            to: new Date(day + 3 * 86400000).toISOString(),
            timezone: browserZone,
          },
          signal,
        );
        if (signal.aborted) return;
        // en-US gives US abbreviations (PST, EST); other zones fall back to GMT±N.
        const dateFormat = new Intl.DateTimeFormat("en-US", {
          timeZone: result.timeZone,
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          timeZoneName: "short",
        });
        // Every listed Slot is on the picked date, so show only the time.
        const timeFormat = new Intl.DateTimeFormat(undefined, {
          timeZone: result.timeZone,
          hour: "numeric",
          minute: "2-digit",
        });
        const abbr = dateFormat
          .formatToParts(day + 432e5)
          .find((part) => part.type === "timeZoneName").value;
        // Every Slot below is on this day; the heading carries date + zone.
        zone.textContent = `${new Date(day).toLocaleDateString(undefined, {
          timeZone: "UTC",
          weekday: "long",
          month: "long",
          day: "numeric",
        })} · ${abbr}`;
        const fragment = document.createDocumentFragment();
        for (const slot of result.slots) {
          const start = new Date(slot.start);
          const parts = dateFormat.formatToParts(start);
          const date = ["year", "month", "day"]
            .map((type) => parts.find((part) => part.type === type).value)
            .join("-");
          if (date !== selectedDate) continue;
          const button = document.createElement("button");
          button.type = "button";
          button.setAttribute("aria-pressed", "false");
          const startTime = document.createElement("time");
          startTime.dateTime = slot.start;
          startTime.textContent = timeFormat.format(start);
          button.append(startTime);
          button.addEventListener("click", () => {
            if (bookingPending) return;
            for (const other of slots.querySelectorAll("button"))
              other.setAttribute("aria-pressed", String(other === button));
            status.textContent = `Selected: ${button.textContent}.`;
            selectedSlot = slot;
            form.hidden = false;
          });
          fragment.append(button);
        }
        status.textContent = fragment.childElementCount
          ? "Choose an available time."
          : "No available times on this date. Try another date.";
        slots.replaceChildren(fragment);
      } catch {
        if (!signal.aborted) {
          slots.replaceChildren();
          zone.textContent = "";
          status.textContent = "Booking unavailable. Please try again later.";
        }
      }
    }

    form.addEventListener(
      "submit",
      async (event) => {
        event.preventDefault();
        if (bookingPending || !selectedSlot || !form.reportValidity()) return;
        const details = Object.fromEntries(new FormData(form));
        const answers = Object.fromEntries(
          [...questions.querySelectorAll("[data-question]")].map((input) => [
            input.dataset.question,
            input.type === "checkbox" ? input.checked : input.value,
          ]),
        );
        bookingPending = true;
        serviceInput.disabled = dateInput.disabled = true;
        form.querySelector("fieldset").disabled = true;
        for (const button of slots.querySelectorAll("button"))
          button.disabled = true;
        status.textContent = "Booking your time…";
        try {
          const result = await get("book", {}, lifecycle.signal, {
            service: serviceInput.value,
            slotStart: selectedSlot.start,
            timezone: browserZone,
            ...details,
            answers,
            ...(root.dataset.productId
              ? {
                  subjectProduct: {
                    id: root.dataset.productId,
                    title: root.dataset.productTitle,
                  },
                }
              : {}),
          });
          if (lifecycle.signal.aborted) return;
          if (result.status === "confirmed") {
            status.textContent =
              "Booking confirmed. Google Calendar will send your invitation by email.";
            form.reset();
            form.hidden = true;
            slots.replaceChildren();
            selectedSlot = undefined;
          } else if (result.status === "slot-taken") {
            status.textContent =
              "That slot was just taken. Choose another time or date.";
            const taken = slots.querySelector('[aria-pressed="true"]');
            taken?.remove();
            selectedSlot = undefined;
            form.hidden = true;
          } else {
            throw new Error("Booking unavailable");
          }
        } catch {
          if (!lifecycle.signal.aborted)
            status.textContent = "Booking unavailable. Please try again later.";
        } finally {
          bookingPending = false;
          serviceInput.disabled = dateInput.disabled = false;
          form.querySelector("fieldset").disabled = false;
          for (const button of slots.querySelectorAll("button"))
            button.disabled = false;
        }
      },
      { signal: lifecycle.signal },
    );

    form.hidden = true;
    serviceInput.replaceChildren(new Option("Choose a Service", ""));
    serviceInput.disabled = true;
    dateInput.disabled = true;
    // Start on today (browser date) so a fixed Service shows times at once.
    dateInput.min = dateInput.value = new Date().toLocaleDateString("en-CA");
    slots.replaceChildren();
    zone.textContent = "";
    description.hidden = price.hidden = true;
    status.textContent = "Loading Services…";
    serviceInput.addEventListener("change", askQuestions, {
      signal: lifecycle.signal,
    });
    serviceInput.addEventListener("change", loadSlots, {
      signal: lifecycle.signal,
    });
    dateInput.addEventListener("change", loadSlots, {
      signal: lifecycle.signal,
    });
    get("services", { services: root.dataset.services || "" }, lifecycle.signal)
      .then((result) => {
        if (lifecycle.signal.aborted) return;
        services = result.services;
        for (const service of services)
          serviceInput.add(new Option(service.name, service.handle));
        serviceInput.disabled = !services.length;
        // Nothing to choose: name the only Service instead of listing it.
        if (services.length === 1) {
          serviceInput.value = services[0].handle;
          serviceInput.parentElement.hidden = true;
          if (name) {
            name.textContent = services[0].name;
            name.hidden = false;
          }
        }
        askQuestions();
        if (serviceInput.value) return loadSlots();
        status.textContent = services.length
          ? "Choose a Service and a date to see available times."
          : "No Services available.";
      })
      .catch(() => {
        if (!lifecycle.signal.aborted)
          status.textContent = "Booking unavailable. Please try again later.";
      });
    return () => {
      lifecycle.abort();
      slotRequest?.abort();
    };
  }

  function register() {
    if (customElements.get("appointments-widget")) return;
    customElements.define(
      "appointments-widget",
      class extends HTMLElement {
        connectedCallback() {
          const start = () => {
            if (this.isConnected) this.cleanup ??= mount(this);
          };
          // In a closed drawer, request nothing until it is opened.
          const drawer = this.closest("details:not([open])");
          if (drawer) drawer.addEventListener("toggle", start, { once: true });
          else start();
        }
        disconnectedCallback() {
          this.cleanup?.();
          this.cleanup = undefined;
        }
      },
    );
  }
  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", register, { once: true });
  else register();
})();
