"""Run locally after starting your own bot. Never logs a token or Telegram data."""
from getpass import getpass
import json
import urllib.request
import secrets

code = secrets.token_hex(4)
print("Открой личный чат со своим ботом и отправь ему это сообщение:", code)
token = getpass("После отправки вставь токен бота (ввод скрыт) и нажми Enter: ").strip()
try:
    if not token or "/" in token or ":" not in token:
        raise ValueError()
    request = urllib.request.Request(
        "https://api.telegram.org/bot" + token + "/getUpdates",
        data=b'{"timeout": 1}', headers={"Content-Type": "application/json"}
    )
    with urllib.request.urlopen(request, timeout=12) as response:
        updates = json.load(response)["result"]
    for update in reversed(updates):
        message = update.get("message", {})
        chat = message.get("chat", {})
        if chat.get("type") == "private" and message.get("text") == code:
            print("CHAT_ID =", chat["id"])
            break
    else:
        print("Сообщение не найдено. Проверь чат и повтори с новым кодом.")
except Exception:
    print("Запрос не удался. Проверь подключение, токен и отсутствие webhook у бота.")
