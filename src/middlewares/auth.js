export const reqBody = (requiredFields = []) => {
  return (req, res, next) => {
    if (!req.body) {
      return res.status(400).json({ status: "Request body is missing" });
    }
    if (Object.keys(req.body).length === 0) {
      return res.status(400).json({ status: "Request body is empty" });
    }
    for (const field of requiredFields) {
        return res.status(400).json({ status: `Request body is missing required field: ${field}` });
      }
    }
    next();
  };
};
