import { Turnstile, type TurnstileProps } from "~/components/turnstile";
import { Input } from "~/components/ui/input";

import { EMAIL_GATE_ACTION } from "./steps";

export type EmailStepProps = Omit<TurnstileProps, "action"> & { creatorName: string };

// The email gate's field and its Turnstile widget.
export function EmailStep({ creatorName, ...turnstile }: EmailStepProps) {
  return (
    <div className="grid w-full grid-cols-1 gap-3">
      <Input
        label="Email address"
        hint={`Saved for ${creatorName}, who can see and export it. Nobody checks that it is yours.`}
        type="email"
        name="email"
        autoComplete="email"
        maxLength={254}
        className="max-sm:text-base"
        required
      />
      <Turnstile {...turnstile} action={EMAIL_GATE_ACTION} />
      <noscript>
        <p className="text-sm text-danger">
          This step needs JavaScript: it runs a Cloudflare check that you are not a bot. Turn
          JavaScript on and reload the page to unlock this resource.
        </p>
      </noscript>
    </div>
  );
}
