# My Series

## Configuración

| Opción | Descripción |
|---|---|
| `postgres_host` | Nombre o IP del servidor PostgreSQL |
| `postgres_port` | Puerto, normalmente `5432` |
| `postgres_user` | Usuario de PostgreSQL |
| `postgres_password` | Contraseña de PostgreSQL |
| `postgres_database` | Base de datos. Se crea sola si no existe |
| `tmdb_api_key` | Clave de API gratuita de [TMDB](https://www.themoviedb.org/settings/api) |

## Cuenta y acceso

- La app admite **una sola cuenta**, que se crea la primera vez que se abre.
- La cuenta solo se puede crear desde la red local (`http://IP:3001`) o desde la barra lateral de Home Assistant, nunca a través del proxy público.
- Desde la barra lateral no se pide contraseña, porque Home Assistant ya ha identificado al usuario.
- Tras 10 intentos fallidos hay que esperar 15 minutos. La sesión dura 30 días.

Para olvidar la cuenta y crearla de nuevo, ejecuta en la base de datos `DELETE FROM app_users; DELETE FROM app_sessions;`. Las series no se borran.

## Acceso desde fuera de casa

Publica la app con un proxy inverso con HTTPS, como Nginx Proxy Manager. El proxy debe enviar las cabeceras `X-Forwarded-For` y `X-Forwarded-Proto`. **No abras el puerto 3001 en el router**: sin el proxy, la app no distingue internet de tu red local.
