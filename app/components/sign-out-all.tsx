import { Form } from "react-router";

import { Button } from "~/components/ui/button";
import { Card } from "~/components/ui/card";

// Ends every session of the signed-in user (SPEC §10), on /settings and, for admins, who may have no
// workspace and so no settings, on /admin.
export function SignOutAll() {
  return (
    <Card className="mt-4">
      <h2 className="text-lg font-semibold">Devices</h2>
      <p className="mt-2 text-sm text-muted">
        Ends every session of your account, on this device too. You can sign in again right away.
      </p>
      <Form method="post" action="/sign-out?all" className="mt-4">
        <Button type="submit" variant="secondary">
          Sign out of all devices
        </Button>
      </Form>
    </Card>
  );
}
