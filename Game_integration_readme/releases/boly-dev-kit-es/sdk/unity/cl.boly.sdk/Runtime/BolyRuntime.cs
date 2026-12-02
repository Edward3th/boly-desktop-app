using System;
using System.Collections;
using System.Globalization;
using System.Text;
using UnityEngine;
using UnityEngine.Networking;
using UnityEngine.SceneManagement;

namespace Boly
{
    // Motor interno del SDK: lee los argumentos, valida la sesion y mantiene el
    // heartbeat. Lo crea Bootstrap() antes de cargar la primera escena, en un
    // GameObject con DontDestroyOnLoad, asi que no hay que colocarlo en ninguna
    // escena. Contrato completo en spec/PROTOCOL.md §3.
    [AddComponentMenu("")]
    internal sealed class BolyRuntime : MonoBehaviour
    {
        const string HeartbeatPath = "/v1/validate/validate";
        const int MaxConsecutiveFailures = 4;
        // Una peticion colgada cuenta como fallo en vez de detener el heartbeat.
        const int RequestTimeoutSeconds = 15;

        // La instancia activa; null si el SDK esta desactivado en este build.
        internal static BolyRuntime Instance { get; private set; }

        // Cola de logros; null en modo editor.
        internal BolyAchievementQueue Achievements { get; private set; }

        BolySettings settings;
        BolyLaunchArgs launch;

        // Carpeta de avisos para la app de Boly (-boly_events_dir), o null.
        internal string EventsDir => launch.EventsDir;
        bool firstValidation = true;
        int consecutiveFailures;
        bool ending;
        // La ultima respuesta fallida, para los avisos a la app (spec §5.2).
        int lastStatus;
        string lastError = "";

        [RuntimeInitializeOnLoadMethod(RuntimeInitializeLoadType.BeforeSceneLoad)]
        static void Bootstrap()
        {
            var settings = BolySettings.Load();
            if (!Application.isEditor && !settings.enabledInBuilds) return;

            var host = new GameObject("[Boly SDK]");
            DontDestroyOnLoad(host);
            var runtime = host.AddComponent<BolyRuntime>();
            runtime.settings = settings;
            Instance = runtime;
        }

        void OnDestroy()
        {
            if (Instance == this) Instance = null;
        }

        IEnumerator Start()
        {
            launch = BolyLaunchArgs.Parse(Environment.GetCommandLineArgs());
            BolySDK.Session.GameId = launch.GameId;

            if (string.IsNullOrEmpty(launch.Key) || launch.GameId < 0)
            {
                if (Application.isEditor)
                {
                    // Modo editor: sin app de Boly no hay sesion real. Se marca
                    // listo para que el juego se pueda probar con Play.
                    BolySDK.Session.IsEditor = true;
                    // Un frame de espera: deja que la escena se suscriba a OnReady.
                    yield return null;
                    BecomeReady();
                    yield break;
                }

                Debug.LogError("[Boly] Falta -key: el juego debe abrirse desde la app de Boly.");
                EndSession(BolyEndReason.MissingKey);
                yield break;
            }

            Achievements = new BolyAchievementQueue(this, launch.ApiBase, launch.GameId, launch.Key);

            // Validacion inicial. Un 403 cierra el juego; un fallo transitorio se
            // reintenta pronto, porque en una sala con muchos alumnos la red
            // puede fallar justo al abrir (spec §3, regla 1).
            yield return Heartbeat();
            while (firstValidation && !ending)
            {
                yield return new WaitForSecondsRealtime(FirstRetryDelay());
                if (!ending) yield return Heartbeat();
            }

            // Heartbeat periodico. WaitForSecondsRealtime (no WaitForSeconds):
            // debe seguir aunque el juego pause con Time.timeScale = 0; si se
            // congela, la sesion expira en el servidor (TTL 5 min) y el juego
            // se cierra.
            while (!ending)
            {
                yield return new WaitForSecondsRealtime(launch.HeartbeatSeconds);
                if (!ending) yield return Heartbeat();
            }
        }

        IEnumerator Heartbeat()
        {
            // Solo game_id + key. Sin header Authorization: la key es la credencial.
            string body = JsonUtility.ToJson(new HeartbeatRequest { game_id = launch.GameId, key = launch.Key });

            using (var request = new UnityWebRequest(launch.ApiBase + HeartbeatPath, UnityWebRequest.kHttpVerbPOST))
            {
                request.uploadHandler = new UploadHandlerRaw(Encoding.UTF8.GetBytes(body));
                request.downloadHandler = new DownloadHandlerBuffer();
                request.SetRequestHeader("Content-Type", "application/json");
                request.SetRequestHeader("X-Boly-SDK", BolySDK.SdkHeader);
                request.timeout = RequestTimeoutSeconds;

                yield return request.SendWebRequest();

                if (request.result == UnityWebRequest.Result.Success)
                {
                    consecutiveFailures = 0;
                    ApplyResponse(request.downloadHandler.text);
                    if (firstValidation)
                    {
                        firstValidation = false;
                        BecomeReady();
                    }
                    else
                    {
                        // Hay red y sesion: buen momento para reintentar lo pendiente.
                        Achievements.Retry();
                    }
                    yield break;
                }

                lastStatus = (int)request.responseCode;
                lastError = Describe(request);

                // 403 = sesion invalida / reemplazada / expirada / sin acceso.
                if (lastStatus == 403)
                {
                    Debug.LogError("[Boly] Sesion rechazada (403): " + lastError);
                    EndSession(BolyEndReason.Rejected);
                    yield break;
                }

                // Fallo transitorio (400, 429, 5xx, red): una conexion inestable
                // puede perder 1-2 latidos sin estar caida, asi que se toleran
                // varios, tambien en la validacion inicial.
                consecutiveFailures++;
                Debug.LogWarning("[Boly] Heartbeat fallido " + consecutiveFailures + "/" + MaxConsecutiveFailures + " (" + lastStatus + "): " + lastError);
                WriteSessionNotice("heartbeat_failed", null);
                if (consecutiveFailures >= MaxConsecutiveFailures)
                {
                    EndSession(BolyEndReason.Unreachable);
                }
            }
        }

        void ApplyResponse(string json)
        {
            HeartbeatResponse response;
            try
            {
                response = JsonUtility.FromJson<HeartbeatResponse>(json);
            }
            catch (Exception e)
            {
                // Un 200 con cuerpo raro no invalida la sesion; solo se pierden los datos extra.
                Debug.LogWarning("[Boly] Respuesta de heartbeat ilegible: " + e.Message);
                return;
            }
            if (response == null) return;

            var session = BolySDK.Session;
            session.SubscriptionAccess = response.subscriptionAccess;
            if (!string.IsNullOrEmpty(response.session_id)) session.SessionId = response.session_id;
            if (!string.IsNullOrEmpty(response.learner_id)) session.LearnerId = response.learner_id;

            if (!string.IsNullOrEmpty(response.server_time) &&
                DateTime.TryParse(response.server_time, CultureInfo.InvariantCulture,
                    DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out DateTime serverUtc))
            {
                BolySDK.SyncServerTime(serverUtc);
            }
        }

        void BecomeReady()
        {
            BolySDK.MarkReady();

            if (Achievements != null)
            {
                StartCoroutine(Achievements.OnSessionReady(BolySDK.Session.LearnerId));
                if (launch.TestAchievementAllowed) BolySDK.Achievements.Unlock(launch.TestAchievement);
            }

            int scene = settings != null ? settings.sceneOnReady : -1;
            if (scene >= 0 && scene < SceneManager.sceneCountInBuildSettings &&
                SceneManager.GetActiveScene().buildIndex != scene)
            {
                // Asincrono: LoadScene (sincrono) bloquea el hilo principal y con
                // una escena pesada se saltan heartbeats.
                SceneManager.LoadSceneAsync(scene);
            }
        }

        // Espera antes de reintentar el primer heartbeat: 2, 4 y 8 s, mas un
        // azar de hasta 1 s para que un curso entero no reintente a la vez.
        float FirstRetryDelay()
        {
            return (1 << Mathf.Clamp(consecutiveFailures, 1, 3)) + UnityEngine.Random.value;
        }

        // El cuerpo de la respuesta (el API explica ahi un 403), o el error de
        // red si no hubo respuesta.
        static string Describe(UnityWebRequest request)
        {
            string text = request.responseCode > 0 && request.downloadHandler != null
                ? request.downloadHandler.text
                : null;
            if (string.IsNullOrEmpty(text)) text = request.error ?? "";
            return text.Length > BolyAppNotice.MaxErrorLength ? text.Substring(0, BolyAppNotice.MaxErrorLength) : text;
        }

        static string ReasonCode(BolyEndReason reason)
        {
            switch (reason)
            {
                case BolyEndReason.MissingKey: return "missing_key";
                case BolyEndReason.Rejected: return "rejected";
                default: return "unreachable";
            }
        }

        // Avisa a la app de un heartbeat fallido o del cierre (spec §5.2), para
        // su registro de errores.
        void WriteSessionNotice(string type, string reason)
        {
            BolyAppNotice.WriteSession(launch.EventsDir, new BolyAppNotice.SessionNotice
            {
                type = type,
                reason = reason,
                http_status = lastStatus,
                error = lastError,
                failures = consecutiveFailures,
                ready = BolySDK.IsReady,
                seconds = (int)Time.realtimeSinceStartup,
                session_id = BolySDK.Session.SessionId
            });
        }

        void EndSession(BolyEndReason reason)
        {
            if (ending) return;
            ending = true;
            WriteSessionNotice("session_ended", ReasonCode(reason));
            BolySDK.NotifySessionEnded(reason);
#if UNITY_EDITOR
            UnityEditor.EditorApplication.isPlaying = false;
#else
            Application.Quit();
#endif
        }

        [Serializable]
        class HeartbeatRequest
        {
            public int game_id;
            public string key;
        }

        [Serializable]
        class HeartbeatResponse
        {
            public bool state;
            public bool subscriptionAccess;
            public string session_id;
            public string learner_id;
            public string server_time;
        }
    }
}
