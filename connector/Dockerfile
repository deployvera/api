FROM node:24-alpine
RUN apk add --no-cache git openssh-client ca-certificates
WORKDIR /connector
COPY connector.mjs ./connector.mjs
ENTRYPOINT ["node", "/connector/connector.mjs"]
CMD ["sync"]
