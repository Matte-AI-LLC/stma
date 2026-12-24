import { countryOptions } from '../lib/countries';

export const CountryField = ({ code = null }: { code?: string | null }) => (
  <div class="field">
    <label for="profile-country">Country or region <span class="muted">(optional)</span></label>
    <select class="in" id="profile-country" name="country" autocomplete="country" aria-describedby="country-help">
      <option value="" selected={!code}>Prefer not to say</option>
      {countryOptions.map(([value, name]) => <option value={value} selected={code === value}>{name}</option>)}
    </select>
    <span id="country-help" class="help">Visible to the service operator for regional reporting. Change or clear it in Account.</span>
  </div>
);
