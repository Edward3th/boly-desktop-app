# Rol de publicación (GitHub Actions → AWS)

Los workflows `Release` (instalador y feed de actualizaciones) y
`Publish developer kit` suben archivos al bucket `mem-testbuk-24092024`. Lo
hacen asumiendo el rol `boly-desktop-release` con OIDC de GitHub: no hay llaves
de AWS guardadas en el repo.

Hasta el 2 de diciembre de 2026 usaban las llaves del usuario de IAM
`boly-releases` en los secretos `AWS_ACCESS_KEY_ID` y `AWS_SECRET_ACCESS_KEY`.
Esas llaves se borraron.

| Archivo | Qué es |
|---|---|
| `stack.json` | El rol y sus permisos. Se despliega en **us-east-2** |

## Qué puede hacer el rol

Solo `s3:PutObject` (y las partes de subidas grandes) en:

- `boly-Setup.exe`: el instalador que se descarga desde la web.
- `updates/*`: el feed que leen las apps instaladas.
- `devkit/boly-dev-kit-es.zip`: el kit para estudios.

No puede leer ni borrar, ni tocar `builds/` o `images/`.

Solo lo puede asumir un workflow que corre en la rama `main` de
`Edward3th/boly-desktop-app`. El repo usa el sujeto OIDC inmutable de GitHub:
el token no dice `repo:Edward3th/boly-desktop-app`, sino
`repo:Edward3th@33163802/boly-desktop-app@947410945`, con los ID numéricos del
dueño y del repo. Así, un repo nuevo con el mismo nombre no puede asumir el rol.

Si el repo cambia de dueño o de nombre, ver el prefijo nuevo y desplegar el
stack con ese `GithubRepo`:

```bash
gh api repos/Edward3th/boly-desktop-app/actions/oidc/customization/sub
```

## Crear o actualizar

```bash
aws cloudformation deploy --region us-east-2 --stack-name boly-desktop-release --template-file infra/release/stack.json --capabilities CAPABILITY_NAMED_IAM --profile boly-admin
```

El proveedor OIDC de GitHub ya existe en la cuenta (lo crea el stack de la web,
en `ffstudios-shop/infra/web`).

Al actualizar, `deploy` conserva los parámetros que ya tenía el stack aunque
cambie su valor por defecto en `stack.json`. Para cambiar uno, pasarlo con
`--parameter-overrides`.

El usuario de IAM `boly-releases` quedó sin llaves y ya no se usa. Se puede
borrar junto con su política `boly-s3-release-upload`.

## Secretos que siguen en el repo

`AWS_REGION` y `AWS_S3_BUCKET` no son secretos de verdad, pero los workflows los
leen de ahí para armar las rutas y las URL.
