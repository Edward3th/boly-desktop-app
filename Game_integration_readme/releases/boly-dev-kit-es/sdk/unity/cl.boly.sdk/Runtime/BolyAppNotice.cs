using System;
using System.IO;
using UnityEngine;

namespace Boly
{
    // Avisos para la app de Boly (spec/PROTOCOL.md §5.1 y §5.2): cada logro
    // recien desbloqueado, para su aviso tipo Steam encima del juego, y cada
    // heartbeat fallido y el motivo del cierre, para su registro de errores.
    //
    // La app pasa una carpeta en -boly_events_dir y el SDK deja ahi un archivo
    // JSON por aviso: primero .tmp y despues renombrado, asi la app nunca lee
    // uno a medias. Sin red ni puertos. Si no hay carpeta (editor, build
    // abierto a mano, app antigua) no se escribe nada, y un error de disco se
    // ignora: nunca afecta al juego.
    internal static class BolyAppNotice
    {
        // El texto de error de un aviso se corta a este largo.
        internal const int MaxErrorLength = 200;

        [Serializable]
        class UnlockNotice
        {
            public string type = "achievement_unlocked";
            public string api_name;
            public int current;
            public int target;
            public string ts;
        }

        // heartbeat_failed o session_ended (§5.2).
        [Serializable]
        internal class SessionNotice
        {
            public string type;
            // Solo en session_ended: missing_key, rejected o unreachable.
            public string reason;
            // Codigo HTTP de la ultima respuesta; 0 = sin respuesta (sin red,
            // timeout).
            public int http_status;
            // El cuerpo de la respuesta, o el error de red si no hubo respuesta.
            public string error;
            // Heartbeats fallidos seguidos, contando este.
            public int failures;
            // false mientras se reintenta el primer heartbeat.
            public bool ready;
            // Segundos desde que abrio el juego.
            public int seconds;
            public string session_id;
            public string sdk;
            public string ts;
        }

        internal static void WriteUnlock(string eventsDir, BolyAchievementState state)
        {
            if (state == null) return;
            Write(eventsDir, new UnlockNotice
            {
                api_name = state.ApiName,
                current = state.Current,
                target = state.Target,
                ts = DateTime.UtcNow.ToString("o")
            }, "del logro " + state.ApiName);
        }

        internal static void WriteSession(string eventsDir, SessionNotice notice)
        {
            notice.sdk = BolySDK.SdkHeader;
            notice.ts = DateTime.UtcNow.ToString("o");
            Write(eventsDir, notice, "(" + notice.type + ")");
        }

        static void Write(string eventsDir, object notice, string what)
        {
            if (string.IsNullOrEmpty(eventsDir) || !Directory.Exists(eventsDir)) return;
            try
            {
                var name = Guid.NewGuid().ToString("N");
                var tmp = Path.Combine(eventsDir, name + ".json.tmp");
                File.WriteAllText(tmp, JsonUtility.ToJson(notice));
                File.Move(tmp, Path.Combine(eventsDir, name + ".json"));
            }
            catch (Exception e)
            {
                Debug.LogWarning("[Boly] No se pudo avisar a la app " + what + ": " + e.Message);
            }
        }
    }
}
