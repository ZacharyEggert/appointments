import { http, HttpResponse } from "msw";

interface FakeEmail {
  from: string;
  to: string[];
  reply_to: string;
  subject: string;
  html: string;
}

export const fakeResend = {
  // Every request the API received, including ones it refused.
  requests: [] as FakeEmail[],
  respond: undefined as
    ((email: FakeEmail) => Response | undefined) | undefined,
  reset() {
    this.requests = [];
    this.respond = undefined;
  },
};

export const resendHandlers = [
  http.post("https://api.resend.com/emails", async ({ request }) => {
    if (request.headers.get("authorization") !== "Bearer resend_test_key")
      return HttpResponse.json(
        { statusCode: 401, name: "validation_error" },
        { status: 401 },
      );
    const email = (await request.json()) as FakeEmail;
    fakeResend.requests.push(email);
    return (
      fakeResend.respond?.(email) ??
      HttpResponse.json({ id: `email${fakeResend.requests.length}` })
    );
  }),
];
