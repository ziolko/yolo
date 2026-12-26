# Small HTTP server

The second test program: an HTTP/1.1 server with an image conversion service, built
on the modules from `examples/imgconv`.

```
build/compiler build examples/httpd/main.yolo --root examples -o build/httpd

                        # then http://localhost:8080: a form for uploading an image; Enter stops
curl http://localhost:8080/hello?name=Ala
curl 'http://localhost:8080/about?name=Ala&to=qoi'   # HTML page built as a tree
curl --data-binary @image.png 'http://localhost:8080/convert?to=qoi' -o image.qoi
curl --data-binary @image.png http://localhost:8080/info
node examples/httpd/test.js
```

The server does not need JavaScript: the compiler builds it (`build/compiler` is the result
of `node tools/bootstrap.js`), and `test.js` is only tests. The program opens the port itself
through `std/net`, and each connection is handled by a separate actor (`Session` in `main.yolo`).
A failure while handling a request gives a 500 response, and the server keeps running.

| File | What it does |
| --- | --- |
| `main.yolo` | routes: `/`, `/hello`, `/about`, `/info`, `/convert` |
| `http.yolo` | request parsing (line, headers, query, body) and writing the response |
| `text.yolo` | `split`, `trim`, `lower`, `%XX` decoding, the `json` tag |
| `html.yolo` | HTML as a tree of functions (`ul([li(["a"])])`), escaping on output |

Limitations:

- Everything runs on one thread: connections interleave at `await` points
  (waiting on the socket), but a long computation, e.g. converting a large image,
  blocks the others.
- One connection is one request (`Connection: close`).
