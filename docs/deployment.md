# Deployment

This project can be deployed using either the default color scheme or with a customized color scheme.

## Deploying a version with the default color scheme

### Initial configuration

In order to deploy the project you will need to create a general configuration
file. As a starting point for your config file you can copy
`sdad-config.json.example` to `sdad-config.json`.

The example config includes `sessionSecretPath` which points to the
path where `frontend-token-secret` is located. Configuring the secret
involves creating the file `secrets/frontend-token-secret.txt`.
This can be done by using the following command:

```sh
openssl rand -base64 32 > secrets/frontend-token-secret.txt
```

In the `secrets` folder you also need to create the files

- `frontend-next-auth-secret.txt`
- `frontend-oidc-client-id.txt`
- `frontend-oidc-client-secret.txt`

The options available in the config file can be described as follows:
| Option | Type | Description |
| :----- | :--- | :---------- |
| `sessionSecretPath` | File path | Path to session secret file. |
| `oidcClientSecretPath` | File path | Path to OIDC client secret file. |
| `oidcClientIdPath` | File path | Path to OIDC client id file. |
| `sdaBaseUrl` | HTTP url | The base url to the SDA Download API. |
| `nextAuthUrl` | HTTP url | The url to use for authentication in the app. |
| `oidcRoot` | HTTP url | Url to the OIDC provider. |
| `oidcAcrValues` | Array of strings | (Optional) Default is `[]`. Authentication context class references the login must be made with. Set to `["https://refeds.org/profile/mfa"]` to require multi-factor authentication with LS Login. The values are sent as `acr_values` in the authorization request and the `acr` claim of the returned ID token must be one of them, otherwise no session is created. See [Multi-factor authentication](#multi-factor-authentication). |
| `allowHttp` | boolean | (Optional) Default is `false`. Recommendation for development setup is `true` and in production this option should be `false` or unset. |

### Multi-factor authentication

LS Login lets users protect their account with a second factor, such as a
code generating app, following the
[REFEDS MFA profile](https://refeds.org/profile/mfa).

By default (`oidcAcrValues` unset or `[]`) the app neither requests nor
checks MFA, which is the behaviour of earlier releases. LS Login may still
ask a user for their second factor, depending on that user's own MFA
settings in LS Login, and such a login works as any other.

To *require* MFA for everyone, set:

```json
"oidcAcrValues": ["https://refeds.org/profile/mfa"]
```

The value is sent as the `acr_values` parameter of the authorization request,
asking LS Login to authenticate the user with a second factor, and the `acr`
claim of the ID token LS Login returns is checked against it. Both steps are
needed: `acr_values` is only a request and a provider may still authenticate
the user in a weaker context. A login whose `acr` is missing or not one of
the configured values gets no session; the user is sent back to the sign-in
page with a message saying that MFA is required. The rejected `acr` is
logged as a warning.

The option mirrors `OIDC_ACRVALUES` (`global.oidc.acrValues` in the Helm
chart) of `sda-auth`, so the same value can be used for both services.

### Customizing the help page

The deployed website contains a page "Help" on which you can display whatever instructions you like.
This project contains a file `frontend/src/app/help-content.json` that already contains instructions.
You can modify the file to change, shorten or extend the existing instructions.

The JSON file is structured as a list of help sections. Each section can define a heading level and heading text, followed by one or more paragraphs.
A paragraph can either be plain text or an object containing links. Each link requires a display text and a URL (href).

For example, a section may contain:

- level – the heading level, 2,3 or 4
- heading – the heading text
- paragraphs – a list of text paragraphs and/or link groups
- links – a list of links
- text – the text displayed for a link
- href – the URL the link points to

The JSON file is checked by a validation script in `frontend/src/lib/validateHelpContent.ts` at runtime so invalid or unsupported structures will cause validation to fail and display an error message on the "Help" page. The file contains TypeScript type definitions that can also help you when formatting the JSON file.

### Startup

Run

```sh
./compose-prod.sh up
```

This will pull the latest Docker image from [the GitHub Container Registry (GHCR)](https://ghcr.io/nbisweden/sda-download-ui) and run the project based on that.

## Deploying a version with a custom color scheme

The user interface is built with a color palette based on eight base colors. To customize these colors you need to create a file `frontend/src/app/_theme_vars.local.scss`. Create it by copying the example file `frontend/src/app/_theme_vars.local.scss.example`. You will find eight color variables defined by RGB-codes that you can change to set different colors.

### Choosing colors

Be careful when choosing a new set of colors. The default color scheme has been thoroughly tested to fulfill design best practices and [web accessibility standards](https://www.w3.org/TR/WCAG21/). It works well even for visually impaired people (i.e. different variants of color blindness). If you are deploying this project as a public organization in Sweden, you are [required by law](https://www.digg.se/webbriktlinjer/lagar-och-krav) to fulfill these web accessibility standards.

If you decide to choose your own colors, you can test their accessibility using tools like [WAVE](https://wave.webaim.org/extension/) or [Colourblindly](https://chromewebstore.google.com/detail/colorblindly/floniaahmccleoclneebhhmnjgdfijgg?hl=en&pli=1).

### Configuration

Follow the same configuration steps as described above for the deployment of the default version.

### Building

Run

```sh
./compose-prod.sh build
```

### Startup

Run

```sh
./compose-prod.sh up
```

This will run the project based on the local image you just built, using the custom colors.
