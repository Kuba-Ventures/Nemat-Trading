// A field people never see or reach. Form bots fill every input, and the API
// drops any sign-up where this has a value (artifacts/api-server/src/lib/signupFilter.ts).
// Kept inside the form's own `relative` box so it can't stretch the page.
export const SIGNUP_HONEYPOT_FIELD = "nt_hp_field";

export function SignupHoneypot({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return (
    <div aria-hidden="true" className="absolute left-0 top-0 h-px w-px overflow-hidden opacity-0 pointer-events-none">
      <label>
        Leave this empty
        <input
          type="text"
          name={SIGNUP_HONEYPOT_FIELD}
          tabIndex={-1}
          autoComplete="off"
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
      </label>
    </div>
  );
}
